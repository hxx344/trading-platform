// 工作台底部行情滚动条配置持久化存储：独立保存于 <dataDir>/ticker-tape-config.json，
// 零 SQLite/config.json 迁移，原子落盘 + 乐观锁 revision（L089），回滚至 v0.322.0 完全无损。
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ContractError, exactKeys } from '../contracts.ts';
import {
  MAX_CUSTOM_TICKER_SYMBOLS,
  TICKER_SECTIONS,
  TICKER_SPEED_PROFILES,
  defaultTickerTapeConfig,
  defaultTickerTapeConfigFields,
  parseTickerSymbolList,
  parseTickerTapeConfig,
  type TickerSectionId,
  type TickerSpeedProfile,
  type TickerTapeConfig,
  type TickerTapeConfigFields,
} from '../ticker-tape.ts';

export const TICKER_TAPE_CONFIG_FILE = 'ticker-tape-config.json';
const MAX_CONFIG_BYTES = 16 * 1024;
const SPEED_SET = new Set<string>(TICKER_SPEED_PROFILES);
const SECTION_SET = new Set<string>(TICKER_SECTIONS);
const SAVE_KEYS = [
  'expectedRevision',
  'sections',
  'symbols',
  'autoImportPositions',
  'pinPositionsFirst',
  'markPositions',
  'speed',
] as const;

export interface TickerTapeConfigStoreOptions {
  dir?: string;
  now?: () => number;
}

export type TickerTapeConfigSaveResult =
  | { ok: true; config: TickerTapeConfig }
  | { ok: false; reason: 'conflict'; current: TickerTapeConfig };

export interface TickerTapeConfigStore {
  getConfig(): TickerTapeConfig;
  defaults(): TickerTapeConfigFields;
  storageError(): string | null;
  save(rawBody: unknown): TickerTapeConfigSaveResult;
}

function cloneConfig(config: TickerTapeConfig): TickerTapeConfig {
  return {
    ...config,
    sections: { ...config.sections },
    symbols: [...config.symbols],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errnoCode(error: unknown): string | undefined {
  return typeof (error as { code?: unknown } | null)?.code === 'string'
    ? (error as { code: string }).code
    : undefined;
}

function loadFromDisk(filePath: string): { config: TickerTapeConfig; error: string | null } {
  let raw: string;
  if (process.platform !== 'win32') {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    let fd: number;
    try {
      fd = openSync(filePath, flags);
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'ENOENT') return { config: defaultTickerTapeConfig(), error: null };
      if (code === 'ELOOP') {
        return { config: defaultTickerTapeConfig(), error: '底栏配置文件不是常规文件（已拒绝读取符号链接），当前已回退默认配置' };
      }
      return { config: defaultTickerTapeConfig(), error: `无法读取底栏配置文件：${error instanceof Error ? error.message : String(error)}` };
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        return { config: defaultTickerTapeConfig(), error: '底栏配置文件不是常规文件（已拒绝读取符号链接），当前已回退默认配置' };
      }
      if (stat.size > MAX_CONFIG_BYTES) {
        return { config: defaultTickerTapeConfig(), error: '底栏配置文件超过大小限制（16 KiB），当前已回退默认配置' };
      }
      raw = readFileSync(fd, 'utf8');
    } catch (error) {
      return { config: defaultTickerTapeConfig(), error: `无法读取底栏配置文件：${error instanceof Error ? error.message : String(error)}` };
    } finally {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  } else {
    let stat;
    try {
      stat = lstatSync(filePath);
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') return { config: defaultTickerTapeConfig(), error: null };
      return { config: defaultTickerTapeConfig(), error: `无法读取底栏配置文件：${error instanceof Error ? error.message : String(error)}` };
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { config: defaultTickerTapeConfig(), error: '底栏配置文件不是常规文件（已拒绝读取符号链接），当前已回退默认配置' };
    }
    if (stat.size > MAX_CONFIG_BYTES) {
      return { config: defaultTickerTapeConfig(), error: '底栏配置文件超过大小限制（16 KiB），当前已回退默认配置' };
    }
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch (error) {
      return { config: defaultTickerTapeConfig(), error: `无法读取底栏配置文件：${error instanceof Error ? error.message : String(error)}` };
    }
  }
  try {
    const parsed = parseTickerTapeConfig(JSON.parse(raw));
    return { config: parsed, error: null };
  } catch (error) {
    return {
      config: defaultTickerTapeConfig(),
      error: `底栏配置文件损坏，已回退默认配置：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function parseSavePayload(rawBody: unknown): {
  expectedRevision: number;
  sections: Record<TickerSectionId, boolean>;
  symbols: string[];
  autoImportPositions: boolean;
  pinPositionsFirst: boolean;
  markPositions: boolean;
  speed: TickerSpeedProfile;
} {
  let obj: Record<string, unknown>;
  try {
    obj = exactKeys(rawBody, SAVE_KEYS);
  } catch (error) {
    throw new ContractError(400, 'invalid_ticker_tape_config', error instanceof Error ? error.message : '底栏设置参数无效');
  }
  const expectedRevision = obj.expectedRevision;
  if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw new ContractError(400, 'invalid_ticker_tape_config', 'expectedRevision 须为非负整数');
  }
  if (!isRecord(obj.sections)) {
    throw new ContractError(400, 'invalid_ticker_tape_config', 'sections 须为对象');
  }
  const sectionKeys = Object.keys(obj.sections);
  if (sectionKeys.length !== TICKER_SECTIONS.length) {
    throw new ContractError(400, 'invalid_ticker_tape_config', 'sections 必须包含全部板块开关');
  }
  const sections = {} as Record<TickerSectionId, boolean>;
  for (const key of sectionKeys) {
    if (!SECTION_SET.has(key) || typeof obj.sections[key] !== 'boolean') {
      throw new ContractError(400, 'invalid_ticker_tape_config', `板块开关无效：${key}`);
    }
    sections[key as TickerSectionId] = obj.sections[key] as boolean;
  }
  let symbols: string[];
  try {
    symbols = parseTickerSymbolList(obj.symbols, MAX_CUSTOM_TICKER_SYMBOLS);
  } catch (error) {
    throw new ContractError(400, 'invalid_ticker_tape_config', error instanceof Error ? error.message : '自选品种列表无效');
  }
  if (
    typeof obj.autoImportPositions !== 'boolean'
    || typeof obj.pinPositionsFirst !== 'boolean'
    || typeof obj.markPositions !== 'boolean'
  ) {
    throw new ContractError(400, 'invalid_ticker_tape_config', '持仓导入选项须为布尔值');
  }
  if (typeof obj.speed !== 'string' || !SPEED_SET.has(obj.speed)) {
    throw new ContractError(400, 'invalid_ticker_tape_config', '滚动速度档位须为 slow、normal 或 fast');
  }
  return {
    expectedRevision,
    sections,
    symbols,
    autoImportPositions: obj.autoImportPositions,
    pinPositionsFirst: obj.pinPositionsFirst,
    markPositions: obj.markPositions,
    speed: obj.speed as TickerSpeedProfile,
  };
}

function writeAtomic(filePath: string, text: string): void {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength > MAX_CONFIG_BYTES) {
    throw new ContractError(400, 'invalid_ticker_tape_config', '配置体积超过上限');
  }
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new ContractError(503, 'ticker_tape_config_storage', '拒绝覆盖非常规文件或符号链接');
    }
  } catch (error) {
    if (error instanceof ContractError) throw error;
    if (errnoCode(error) !== 'ENOENT') {
      throw new ContractError(503, 'ticker_tape_config_storage', `无法检查配置文件状态：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const parent = dirname(filePath);
  let tmpPath = '';
  let fd: number | null = null;
  try {
    mkdirSync(parent, { recursive: true });
    tmpPath = join(parent, `.${TICKER_TAPE_CONFIG_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    fd = openSync(tmpPath, 'wx', 0o600);
    let written = 0;
    while (written < bytes.byteLength) {
      written += writeSync(fd, bytes, written, bytes.byteLength - written);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    try { chmodSync(tmpPath, 0o600); } catch { /* Windows 无 POSIX 权限位 */ }
    renameSync(tmpPath, filePath);
    tmpPath = '';
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (tmpPath) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
    if (error instanceof ContractError) throw error;
    throw new ContractError(
      503,
      'ticker_tape_config_storage',
      `保存底栏设置失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function createTickerTapeConfigStore(options: TickerTapeConfigStoreOptions = {}): TickerTapeConfigStore {
  const clock = options.now ?? Date.now;
  const filePath = options.dir ? join(options.dir, TICKER_TAPE_CONFIG_FILE) : null;
  const initial = filePath ? loadFromDisk(filePath) : { config: defaultTickerTapeConfig(), error: null };
  let current = initial.config;
  let lastError: string | null = initial.error;

  return {
    getConfig: () => cloneConfig(current),
    defaults: () => defaultTickerTapeConfigFields(),
    storageError: () => lastError,
    save(rawBody: unknown): TickerTapeConfigSaveResult {
      const parsed = parseSavePayload(rawBody);
      if (parsed.expectedRevision !== current.revision) {
        return { ok: false, reason: 'conflict', current: cloneConfig(current) };
      }
      const next: TickerTapeConfig = {
        schemaVersion: 1,
        revision: current.revision + 1,
        updatedAt: Math.max(1, Math.trunc(clock())),
        sections: { ...parsed.sections },
        symbols: [...parsed.symbols],
        autoImportPositions: parsed.autoImportPositions,
        pinPositionsFirst: parsed.pinPositionsFirst,
        markPositions: parsed.markPositions,
        speed: parsed.speed,
      };
      if (filePath) {
        try {
          writeAtomic(filePath, JSON.stringify(next, null, 2) + '\n');
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          throw error;
        }
      }
      current = next;
      lastError = null;
      return { ok: true, config: cloneConfig(current) };
    },
  };
}
