// API Key 与热钱包轮换元数据追踪及按周期去重飞书提醒（security-audit.sqlite / key_rotation_records）：
// - 仅保存脱敏标签、来源分类、创建/轮换时间、周期与提醒去重状态，绝不读取或存储任何 API 密钥或私钥原文；
// - 默认周期：交易所 API Key 90 天、热钱包 180 天（可在 7–365 天间按全局或单条目配置）。
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../contracts.ts';
import { redactAuditText } from './audit-log.ts';
import type { KeyRotationItem, KeyRotationKind, KeyRotationView } from './types.ts';

export const DEFAULT_API_KEY_CYCLE_DAYS = 90;
export const DEFAULT_WALLET_CYCLE_DAYS = 180;
export const MIN_ROTATION_CYCLE_DAYS = 7;
export const MAX_ROTATION_CYCLE_DAYS = 365;
export const WARN_BEFORE_DUE_DAYS = 14;

const DAY_MS = 86_400_000;
const SETTING_API_CYCLE = 'key_rotation_api_cycle_days';
const SETTING_WALLET_CYCLE = 'key_rotation_wallet_cycle_days';
const MANUAL_PREFIX = 'manual:';
const MAX_MANUAL_ENTRIES = 64;
/** 已下线模块的自动发现密钥编号：保留 SQLite 历史行支持无损回滚，但对外视图与到期提醒静默隐藏。 */
const RETIRED_AUTO_KEY_IDS = new Set([
  'secrets:cex-wick:gate',
  'secrets:cex-wick:bitget',
  'secrets:cex-wick:binance',
  'file:cex-wick-accounts.json',
]);
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_SECRET_RE = /\b(?:0x[0-9a-fA-F]{64}|tpr_[A-Za-z0-9_-]{16,}|tps_[A-Za-z0-9_-]{16,}|bot\d{5,16}:[A-Za-z0-9_-]{8,})\b/;

export interface DiscoveredKeyMetadata {
  id: string;
  kind: KeyRotationKind;
  label: string;
  source: string;
  createdAt: number;
}

interface StoredRotationRow {
  id: string;
  kind: KeyRotationKind;
  label: string;
  source: string;
  created_at: number;
  last_rotated_at: number;
  cycle_days: number;
  last_reminded_at: number | null;
  last_reminded_cycle: number | null;
  note: string | null;
  updated_at: number;
}

function validateCycleDays(raw: unknown, fieldLabel = '轮换周期'): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < MIN_ROTATION_CYCLE_DAYS || raw > MAX_ROTATION_CYCLE_DAYS) {
    throw new ContractError(400, 'invalid_cycle_days', `${fieldLabel}须为 ${MIN_ROTATION_CYCLE_DAYS}–${MAX_ROTATION_CYCLE_DAYS} 天的整数`);
  }
  return raw;
}

function validateSafeText(raw: unknown, maxLen: number, fieldLabel: string): string {
  if (typeof raw !== 'string') throw new ContractError(400, 'invalid_input', `${fieldLabel}须为字符串`);
  const trimmed = raw.trim();
  if (FORBIDDEN_SECRET_RE.test(trimmed)) {
    throw new ContractError(400, 'secret_rejected', `${fieldLabel}只能填写脱敏名称，禁止录入私钥或令牌原文`);
  }
  if (!trimmed || [...trimmed].length > maxLen || CONTROL_RE.test(trimmed)) {
    throw new ContractError(400, 'invalid_input', `${fieldLabel}须为 1–${maxLen} 个字符且不含控制字符`);
  }
  return redactAuditText(trimmed, maxLen);
}

function mapRotationRow(row: Record<string, unknown>): StoredRotationRow {
  const kindRaw = String(row.kind);
  const kind: KeyRotationKind = kindRaw === 'hot_wallet' ? 'hot_wallet' : 'api_key';
  return {
    id: String(row.id),
    kind,
    label: String(row.label),
    source: String(row.source),
    created_at: Number(row.created_at),
    last_rotated_at: Number(row.last_rotated_at),
    cycle_days: Number(row.cycle_days),
    last_reminded_at: row.last_reminded_at === null || row.last_reminded_at === undefined ? null : Number(row.last_reminded_at),
    last_reminded_cycle: row.last_reminded_cycle === null || row.last_reminded_cycle === undefined ? null : Number(row.last_reminded_cycle),
    note: row.note === null || row.note === undefined ? null : String(row.note),
    updated_at: Number(row.updated_at),
  };
}

export interface KeyRotationTracker {
  syncDiscovered(items: readonly DiscoveredKeyMetadata[]): void;
  view(): KeyRotationView;
  markRotated(input: { id: string; cycleDays?: number; note?: string; rotatedAt?: number }): KeyRotationView;
  registerManual(input: { label: string; kind: KeyRotationKind; cycleDays?: number; createdAt?: number; note?: string }): KeyRotationView;
  removeManual(id: string): KeyRotationView;
  updateDefaults(input: { apiKeyCycleDays: number; walletCycleDays: number }): KeyRotationView;
  /** 返回本次到期且尚未在当前超期周期内提醒的飞书提醒文案；传 send 时仅在 send 成功后标记已提醒。 */
  dueReminders(send?: (text: string) => void): string[];
}

export function createKeyRotationTracker(
  db: DatabaseSync,
  options: { now?: () => number; discover?: () => readonly DiscoveredKeyMetadata[] } = {},
): KeyRotationTracker {
  const now = options.now ?? Date.now;
  const discover = options.discover;

  db.exec(`
    CREATE TABLE IF NOT EXISTS security_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS key_rotation_records (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      source TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_rotated_at INTEGER NOT NULL,
      cycle_days INTEGER NOT NULL,
      last_reminded_at INTEGER,
      last_reminded_cycle INTEGER,
      note TEXT,
      updated_at INTEGER NOT NULL
    );
  `);

  const selectSetting = db.prepare('SELECT value FROM security_settings WHERE key = ?');
  const upsertSetting = db.prepare(`
    INSERT INTO security_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  const selectAll = db.prepare('SELECT * FROM key_rotation_records ORDER BY kind ASC, label ASC, id ASC');
  const selectById = db.prepare('SELECT * FROM key_rotation_records WHERE id = ?');
  const insertRecord = db.prepare(`
    INSERT INTO key_rotation_records (
      id, kind, label, source, created_at, last_rotated_at, cycle_days,
      last_reminded_at, last_reminded_cycle, note, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
  `);
  const updateDiscoveredLabel = db.prepare(`
    UPDATE key_rotation_records SET label = ?, source = ?, updated_at = ? WHERE id = ?
  `);
  const updateRotated = db.prepare(`
    UPDATE key_rotation_records
    SET last_rotated_at = ?, cycle_days = ?, note = ?, last_reminded_at = NULL, last_reminded_cycle = NULL, updated_at = ?
    WHERE id = ?
  `);
  const updateReminded = db.prepare(`
    UPDATE key_rotation_records SET last_reminded_at = ?, last_reminded_cycle = ?, updated_at = ? WHERE id = ?
  `);
  const deleteById = db.prepare('DELETE FROM key_rotation_records WHERE id = ?');
  const countManual = db.prepare("SELECT COUNT(*) AS cnt FROM key_rotation_records WHERE id LIKE 'manual:%'");

  function readDefaultCycle(key: string, fallback: number): number {
    const row = selectSetting.get(key);
    if (!row) return fallback;
    const parsed = Number(row.value);
    return Number.isInteger(parsed) && parsed >= MIN_ROTATION_CYCLE_DAYS && parsed <= MAX_ROTATION_CYCLE_DAYS
      ? parsed
      : fallback;
  }

  function defaultCycleFor(kind: KeyRotationKind): number {
    return kind === 'hot_wallet'
      ? readDefaultCycle(SETTING_WALLET_CYCLE, DEFAULT_WALLET_CYCLE_DAYS)
      : readDefaultCycle(SETTING_API_CYCLE, DEFAULT_API_KEY_CYCLE_DAYS);
  }

  function syncDiscovered(items: readonly DiscoveredKeyMetadata[]): void {
    const at = now();
    for (const item of items) {
      if (!item.id || item.id.startsWith(MANUAL_PREFIX) || RETIRED_AUTO_KEY_IDS.has(item.id)) continue;
      const existing = selectById.get(item.id);
      const safeLabel = redactAuditText(item.label, 80);
      const safeSource = redactAuditText(item.source, 64);
      if (!existing) {
        const created = Number.isFinite(item.createdAt) && item.createdAt > 0 ? Math.floor(item.createdAt) : at;
        insertRecord.run(
          item.id,
          item.kind,
          safeLabel,
          safeSource,
          created,
          created,
          defaultCycleFor(item.kind),
          null,
          at,
        );
      } else if (String(existing.label) !== safeLabel || String(existing.source) !== safeSource) {
        updateDiscoveredLabel.run(safeLabel, safeSource, at, item.id);
      }
    }
  }

  let lastDiscoveryAt = -Infinity;
  const DISCOVER_TTL_MS = 10_000;

  function refreshDiscovery(force = false): void {
    if (!discover) return;
    const at = now();
    if (!force && at - lastDiscoveryAt < DISCOVER_TTL_MS && at >= lastDiscoveryAt) return;
    lastDiscoveryAt = at;
    try {
      syncDiscovered(discover());
    } catch {
      /* best effort metadata scan; never break security panel */
    }
  }

  function buildItem(row: StoredRotationRow, at: number): KeyRotationItem {
    const cycleMs = row.cycle_days * DAY_MS;
    const dueAt = row.last_rotated_at + cycleMs;
    const ageDays = Math.max(0, Math.floor((at - row.last_rotated_at) / DAY_MS));
    const daysUntilDue = Math.ceil((dueAt - at) / DAY_MS);
    const overdue = at >= dueAt;
    const warnSoon = !overdue && daysUntilDue <= WARN_BEFORE_DUE_DAYS;
    return {
      id: row.id,
      kind: row.kind,
      label: row.label,
      source: row.source,
      createdAt: row.created_at,
      lastRotatedAt: row.last_rotated_at,
      cycleDays: row.cycle_days,
      dueAt,
      ageDays,
      daysUntilDue,
      overdue,
      warnSoon,
      lastRemindedAt: row.last_reminded_at,
      note: row.note,
      manual: row.id.startsWith(MANUAL_PREFIX),
    };
  }

  function view(): KeyRotationView {
    refreshDiscovery();
    const at = now();
    const rows = selectAll.all().map(mapRotationRow).filter(row => !RETIRED_AUTO_KEY_IDS.has(row.id));
    const items = rows.map(row => buildItem(row, at));
    items.sort((a, b) => Number(b.overdue) - Number(a.overdue)
      || Number(b.warnSoon) - Number(a.warnSoon)
      || a.daysUntilDue - b.daysUntilDue
      || a.label.localeCompare(b.label, 'zh-CN'));
    return {
      items,
      summary: {
        total: items.length,
        overdueCount: items.filter(item => item.overdue).length,
        warnSoonCount: items.filter(item => item.warnSoon).length,
        defaultApiKeyCycleDays: readDefaultCycle(SETTING_API_CYCLE, DEFAULT_API_KEY_CYCLE_DAYS),
        defaultWalletCycleDays: readDefaultCycle(SETTING_WALLET_CYCLE, DEFAULT_WALLET_CYCLE_DAYS),
      },
    };
  }

  return {
    syncDiscovered,
    view,

    markRotated({ id, cycleDays, note, rotatedAt }) {
      refreshDiscovery(true);
      if (typeof id !== 'string' || !id.trim()) {
        throw new ContractError(400, 'invalid_id', '缺少有效的凭据条目编号');
      }
      if (RETIRED_AUTO_KEY_IDS.has(id)) {
        throw new ContractError(404, 'key_rotation_unknown', '未找到对应的密钥/钱包轮换条目');
      }
      const existingRaw = selectById.get(id);
      if (!existingRaw) throw new ContractError(404, 'key_rotation_unknown', '未找到对应的密钥/钱包轮换条目');
      const existing = mapRotationRow(existingRaw);
      const nextCycle = cycleDays === undefined ? existing.cycle_days : validateCycleDays(cycleDays);
      const at = now();
      const nextRotatedAt = rotatedAt === undefined ? at : Math.floor(rotatedAt);
      if (!Number.isFinite(nextRotatedAt) || nextRotatedAt <= 0 || nextRotatedAt > at + DAY_MS) {
        throw new ContractError(400, 'invalid_time', '轮换时间戳无效');
      }
      const nextNote = note === undefined
        ? existing.note
        : note.trim() === '' ? null : validateSafeText(note, 120, '备注');
      updateRotated.run(nextRotatedAt, nextCycle, nextNote, at, id);
      return view();
    },

    registerManual({ label, kind, cycleDays, createdAt, note }) {
      if (kind !== 'api_key' && kind !== 'hot_wallet') {
        throw new ContractError(400, 'invalid_kind', '类型须为 api_key（API Key）或 hot_wallet（热钱包）');
      }
      const totalManual = Number(countManual.get()?.cnt ?? 0);
      if (totalManual >= MAX_MANUAL_ENTRIES) {
        throw new ContractError(409, 'key_rotation_limit', `最多手工登记 ${MAX_MANUAL_ENTRIES} 条追踪记录`);
      }
      const safeLabel = validateSafeText(label, 64, '脱敏名称');
      const safeNote = note !== undefined && note.trim() !== '' ? validateSafeText(note, 120, '备注') : null;
      const cycle = cycleDays === undefined ? defaultCycleFor(kind) : validateCycleDays(cycleDays);
      const at = now();
      const ts = createdAt === undefined ? at : Math.floor(createdAt);
      if (!Number.isFinite(ts) || ts <= 0 || ts > at + DAY_MS) {
        throw new ContractError(400, 'invalid_time', '创建时间无效');
      }
      const id = `${MANUAL_PREFIX}${randomBytes(6).toString('hex')}`;
      insertRecord.run(id, kind, safeLabel, 'manual', ts, ts, cycle, safeNote, at);
      return view();
    },

    removeManual(id: string) {
      if (typeof id !== 'string' || !id.startsWith(MANUAL_PREFIX)) {
        throw new ContractError(400, 'key_rotation_protected', '仅允许移除手工登记的追踪条目，自动发现的条目随配置/文件同步');
      }
      const res = deleteById.run(id);
      if (Number(res.changes) === 0) {
        throw new ContractError(404, 'key_rotation_unknown', '未找到对应的手工条目');
      }
      return view();
    },

    updateDefaults({ apiKeyCycleDays, walletCycleDays }) {
      const apiDays = validateCycleDays(apiKeyCycleDays, 'API Key 默认轮换周期');
      const walletDays = validateCycleDays(walletCycleDays, '热钱包默认轮换周期');
      const at = now();
      upsertSetting.run(SETTING_API_CYCLE, String(apiDays), at);
      upsertSetting.run(SETTING_WALLET_CYCLE, String(walletDays), at);
      return view();
    },

    dueReminders(send?: (text: string) => void): string[] {
      refreshDiscovery(false);
      const at = now();
      const rows = selectAll.all().map(mapRotationRow).filter(row => !RETIRED_AUTO_KEY_IDS.has(row.id));
      const texts: string[] = [];
      for (const row of rows) {
        const cycleMs = row.cycle_days * DAY_MS;
        const elapsed = at - row.last_rotated_at;
        if (elapsed < cycleMs) continue;
        const overdueCycle = Math.floor(elapsed / cycleMs);
        if (row.last_reminded_cycle !== null && row.last_reminded_cycle >= overdueCycle) continue;
        const ageDays = Math.floor(elapsed / DAY_MS);
        const overdueDays = Math.max(1, ageDays - row.cycle_days);
        const kindLabel = row.kind === 'hot_wallet' ? '热钱包' : '交易所 API Key';
        const text = `【密钥轮换提醒】${kindLabel}「${row.label}」（来源：${row.source}）已使用 ${ageDays} 天，超过 ${row.cycle_days} 天轮换周期（超期 ${overdueDays} 天）。请及时轮换凭据并在「设置 → 安全加固与密钥轮换」点击「标记已轮换」。`;
        send?.(text);
        updateReminded.run(at, overdueCycle, at, row.id);
        texts.push(text);
      }
      return texts;
    },
  };
}
