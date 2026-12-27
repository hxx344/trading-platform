// L205 名义额度（docs/l205-arbiter.md 第 4、5 节）的前端纯函数：快照校验、文案与表单到请求体的转换。不依赖 DOM。
// 快照里的账户只有脱敏标识（accountMasked、accountRef），不能回传；已有额度项用 scopeId 修改或清除，
// 新建账户级额度需要完整账户键，页面不收集。
import type { L205OverviewSummary } from '../../../src/service/global-risk.ts';
import { formatUsd, parseExternalL205 } from './overview-model.ts';

export const L205_QUOTAS_PATH = '/api/risk/l205/quotas';
export const L205_REFRESH_MS = 10_000;
export const L205_MAX_NOTIONAL_USD = 1_000_000_000;

/** 与 src/service/l205-arbiter.ts 的 L205_MODULE_KEYS 一致。 */
export const L205_QUOTA_MODULES = ['oil', 'hynix', 'goldoil', 'native-spread', 'apyx', 'exdiv-arb', 'crossex', 'options', 'fundingbook'] as const;
export type L205QuotaModule = (typeof L205_QUOTA_MODULES)[number];

export const L205_MODULE_LABELS: Readonly<Record<string, string>> = {
  oil: '原油',
  hynix: '海力士',
  goldoil: '金油',
  'native-spread': '原生跨所',
  apyx: 'Apyx',
  'exdiv-arb': '除息套利',
  crossex: 'CrossEx',
  options: '期权',
  fundingbook: '资金费组合',
  '*': '全部策略',
};

export type L205ScopeKind = 'module' | 'account' | 'module_account';

export const L205_SCOPE_LABELS: Readonly<Record<L205ScopeKind, string>> = {
  module: '按策略',
  account: '按账户',
  module_account: '策略加账户',
};

export interface L205QuotaRow {
  scopeId: string;
  scopeKind: L205ScopeKind;
  module: string;
  venue: string;
  accountMasked: string;
  accountRef: string;
  maxNotionalUsd: number;
  usedNotionalUsd: number | null;
  remainingNotionalUsd: number | null;
  activeReservations: number | null;
  updatedAt: number | null;
}

export interface L205PanelData {
  /** 与 overview.l205 同形的摘要；响应不符合契约时为 null。 */
  summary: L205OverviewSummary | null;
  quotas: L205QuotaRow[];
  storeAvailable: boolean;
  storeError: string | null;
  failClosed: boolean;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const SCOPE_KINDS: readonly L205ScopeKind[] = ['module', 'account', 'module_account'];

/** 不合契约的额度行直接跳过，不按 0 显示。 */
export function parseQuotaRows(raw: unknown): L205QuotaRow[] {
  if (!Array.isArray(raw)) return [];
  const rows: L205QuotaRow[] = [];
  for (const item of raw) {
    if (!isObj(item) || typeof item.scopeId !== 'string' || !item.scopeId) continue;
    if (!SCOPE_KINDS.includes(item.scopeKind as L205ScopeKind) || !finite(item.maxNotionalUsd)) continue;
    rows.push({
      scopeId: item.scopeId,
      scopeKind: item.scopeKind as L205ScopeKind,
      module: typeof item.module === 'string' ? item.module : '*',
      venue: typeof item.venue === 'string' ? item.venue : '*',
      accountMasked: typeof item.accountMasked === 'string' ? item.accountMasked : '*',
      accountRef: typeof item.accountRef === 'string' ? item.accountRef : '*',
      maxNotionalUsd: item.maxNotionalUsd,
      usedNotionalUsd: finite(item.usedNotionalUsd) ? item.usedNotionalUsd : null,
      remainingNotionalUsd: finite(item.remainingNotionalUsd) ? item.remainingNotionalUsd : null,
      activeReservations: finite(item.activeReservations) ? item.activeReservations : null,
      updatedAt: finite(item.updatedAt) ? item.updatedAt : null,
    });
  }
  return rows;
}

export function parseL205Panel(raw: unknown): L205PanelData {
  const obj = isObj(raw) ? raw : {};
  return {
    summary: parseExternalL205(raw),
    quotas: parseQuotaRows(obj.quotas),
    storeAvailable: obj.storeAvailable !== false,
    storeError: typeof obj.storeError === 'string' && obj.storeError ? obj.storeError : null,
    failClosed: obj.failClosed === true,
  };
}

export function quotaScopeText(row: Pick<L205QuotaRow, 'scopeKind' | 'module' | 'venue' | 'accountMasked'>): string {
  const module = L205_MODULE_LABELS[row.module] ?? row.module;
  if (row.scopeKind === 'module') return module;
  const account = row.accountMasked && row.accountMasked !== '*' ? row.accountMasked : `${row.venue}:*`;
  return row.scopeKind === 'account' ? account : `${module} · ${account}`;
}

export function quotaUsageText(row: Pick<L205QuotaRow, 'usedNotionalUsd' | 'maxNotionalUsd'>): string {
  return `${row.usedNotionalUsd === null ? '未知' : formatUsd(row.usedNotionalUsd)} / ${formatUsd(row.maxNotionalUsd)}`;
}

/** 占用比例达到 100% 为高危、80% 为预警；占用未知按预警。 */
export function quotaUsageLevel(row: Pick<L205QuotaRow, 'usedNotionalUsd' | 'maxNotionalUsd'>): 'normal' | 'warn' | 'danger' {
  if (row.usedNotionalUsd === null) return 'warn';
  const ratio = row.maxNotionalUsd > 0 ? row.usedNotionalUsd / row.maxNotionalUsd : 1;
  return ratio >= 1 ? 'danger' : ratio >= 0.8 ? 'warn' : 'normal';
}

export type NotionalParse = { ok: true; value: number } | { ok: false; message: string };

export function parseNotionalInput(text: string): NotionalParse {
  const trimmed = text.trim().replace(/,/g, '');
  if (!trimmed) return { ok: false, message: '请填写名义上限（美元）' };
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return { ok: false, message: '上限须为正数，最多两位小数' };
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0 || value > L205_MAX_NOTIONAL_USD) {
    return { ok: false, message: `上限须大于 0 且不超过 ${L205_MAX_NOTIONAL_USD.toLocaleString('en-US')} 美元` };
  }
  return { ok: true, value };
}

export const isQuotaModule = (value: string): value is L205QuotaModule => (L205_QUOTA_MODULES as readonly string[]).includes(value);

/** 按策略设置：服务端按 module 建立或更新 module:<module> 额度。 */
export function buildModuleQuotaBody(module: L205QuotaModule, maxNotionalUsd: number) {
  return { module, maxNotionalUsd };
}

/** 修改已有额度项：只用 scopeId 回指，不回传账户。 */
export function buildScopeQuotaBody(scopeId: string, maxNotionalUsd: number) {
  return { scopeId, maxNotionalUsd };
}

export function buildClearQuotaBody(scopeId: string) {
  return { scopeId, maxNotionalUsd: null };
}

export function clearQuotaConfirmText(row: Pick<L205QuotaRow, 'scopeKind' | 'module' | 'venue' | 'accountMasked' | 'maxNotionalUsd'>): string {
  return [
    `将清除「${L205_SCOPE_LABELS[row.scopeKind]}：${quotaScopeText(row)}」的名义上限 ${formatUsd(row.maxNotionalUsd)}。`,
    '清除后该范围不再限额，其他范围已设置的上限仍然生效。',
  ].join('\n');
}

export const L205_ACCOUNT_SCOPE_NOTE = '账户级和「策略加账户」上限只能修改或清除已有项：快照里的账户只有脱敏标识，服务端新建这两类上限需要完整账户键，页面不收集完整账号。';
