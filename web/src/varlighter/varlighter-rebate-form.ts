// 返佣对账凭证面板（docs/varlighter.md 第 14 节）不依赖 DOM 的部分：时间输入转换、请求体、状态文案与导出。
// 金额与价格按录入原文提交，校验、换算、差额与状态全部以后端为准。由 web/test/varlighter-rebate-form.test.mjs 覆盖。
import type { RebateAccountKey, RebateCoverageState, RebateEntryView, RebateLedgerView, RebatePeriodView, RebateSource, RebateStatus } from '../../../src/varlighter/rebate-ledger.ts';

export const REBATE_LEDGER_PATH = '/api/varlighter/rebate-ledger';
export const REBATE_ACCOUNTS: readonly { id: RebateAccountKey; label: string }[] = [
  { id: 'entropy', label: 'Entropy 主账户' },
  { id: 'entropy_scalp', label: 'Entropy 剥头皮' },
];
export const REBATE_SOURCE_TEXT: Record<RebateSource, string> = { self: '自返', referrer: '推荐返还' };
export const REBATE_STATUS_TEXT: Record<RebateStatus, string> = { pending: '待收', partial: '部分到账', reconciled: '已核对', over: '超出预期', unverifiable: '不可核对' };
export const REBATE_STATUS_TONE: Record<RebateStatus, 'ok' | 'warn' | 'bad' | 'info' | ''> = { pending: '', partial: 'warn', reconciled: 'ok', over: 'info', unverifiable: 'bad' };
export const REBATE_COVERAGE_TEXT: Record<RebateCoverageState, string> = {
  complete: '成交已采全', open: '结算期未结束', syncing: '成交未同步到期末', unknown_start: '期初覆盖未知', no_sync: '无采集记录',
};

const pad = (value: number) => String(value).padStart(2, '0');
/** `<input type="datetime-local">` 的本地时间文本转毫秒；格式不对或日期不存在返回 null，不做纠正。 */
export function localInputToMs(text: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text.trim());
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1).map(part => part === undefined ? 0 : Number(part)) as [number, number, number, number, number, number];
  const date = new Date(year, month - 1, day, hour, minute, second);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day || date.getHours() !== hour || date.getMinutes() !== minute) return null;
  return date.getTime();
}
export function msToLocalInput(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
export const periodText = (from: number, to: number) => `${msToLocalInput(from).replace('T', ' ')} → ${msToLocalInput(to).replace('T', ' ')}`;

export type BodyResult<T> = { ok: true; body: T } | { ok: false; error: string };

export interface RebatePeriodForm { from: string; to: string }
export function rebatePeriodBody(account: RebateAccountKey, accountHash: string | null, form: RebatePeriodForm): BodyResult<{ account: RebateAccountKey; accountHash: string; from: number; to: number }> {
  if (!accountHash) return { ok: false, error: '这个账户还没有配置，无法保存结算期' };
  const from = localInputToMs(form.from), to = localInputToMs(form.to);
  if (from === null) return { ok: false, error: '请填结算期开始时间' };
  if (to === null) return { ok: false, error: '请填结算期结束时间' };
  if (to <= from) return { ok: false, error: '结算期结束须晚于开始' };
  return { ok: true, body: { account, accountHash, from, to } };
}

export interface RebateReceiptForm {
  source: RebateSource; amount: string; asset: string; receivedAt: string; reference: string;
  priceUsd: string; priceAt: string; priceSource: string; note: string; reason: string;
}
export const emptyReceiptForm = (source: RebateSource = 'self'): RebateReceiptForm => ({
  source, amount: '', asset: 'HYPE', receivedAt: '', reference: '', priceUsd: '', priceAt: '', priceSource: '', note: '', reason: '',
});
/** 更正时以当前修订为底稿；凭证引用原文不保存，留空表示沿用原引用。 */
export function receiptFormOf(entry: RebateEntryView): RebateReceiptForm {
  const rev = entry.current;
  return {
    source: entry.source, amount: rev.amount, asset: rev.asset, receivedAt: msToLocalInput(rev.receivedAt), reference: '',
    priceUsd: rev.priceUsd ?? '', priceAt: rev.priceAt === null ? '' : msToLocalInput(rev.priceAt), priceSource: rev.priceSource ?? '', note: rev.note ?? '', reason: '',
  };
}

type ReceiptFieldsBody = { amount: string; asset: string; receivedAt: number; reference?: string; priceUsd?: string; priceAt?: number; priceSource?: string; note?: string };
function receiptFieldsBody(form: RebateReceiptForm, referenceRequired: boolean): BodyResult<ReceiptFieldsBody> {
  const amount = form.amount.trim(), asset = form.asset.trim(), reference = form.reference.trim();
  if (!amount) return { ok: false, error: '请填实收金额' };
  if (!asset) return { ok: false, error: '请填币种' };
  const receivedAt = localInputToMs(form.receivedAt);
  if (receivedAt === null) return { ok: false, error: '请填收款时间' };
  if (referenceRequired && !reference) return { ok: false, error: '请填凭证引用（交易哈希或转账编号）' };
  const body: ReceiptFieldsBody = { amount, asset, receivedAt };
  if (reference) body.reference = reference;
  const priceUsd = form.priceUsd.trim();
  if (priceUsd) {
    const priceAt = localInputToMs(form.priceAt);
    if (priceAt === null) return { ok: false, error: '填了领币时价格就须填价格时刻' };
    body.priceUsd = priceUsd; body.priceAt = priceAt;
    if (form.priceSource.trim()) body.priceSource = form.priceSource.trim();
  } else if (form.priceAt.trim() || form.priceSource.trim()) {
    return { ok: false, error: '没填领币时价格时不能填价格时刻或来源' };
  }
  if (form.note.trim()) body.note = form.note.trim();
  return { ok: true, body };
}

export function rebateReceiptBody(period: Pick<RebatePeriodView, 'account' | 'accountHash' | 'from' | 'to'>, form: RebateReceiptForm) {
  const fields = receiptFieldsBody(form, true);
  if (!fields.ok) return fields;
  return { ok: true as const, body: { account: period.account, accountHash: period.accountHash, from: period.from, to: period.to, source: form.source, ...fields.body } };
}
export function rebateCorrectBody(entry: RebateEntryView, form: RebateReceiptForm) {
  const fields = receiptFieldsBody(form, false);
  if (!fields.ok) return fields;
  const reason = form.reason.trim();
  if (!reason) return { ok: false as const, error: '请填更正原因' };
  return { ok: true as const, body: { entryId: entry.entryId, revision: entry.current.revision, reason, ...fields.body } };
}
export function rebateVoidBody(entry: RebateEntryView, reason: string): BodyResult<{ entryId: string; revision: number; reason: string }> {
  const text = reason.trim();
  if (!text) return { ok: false, error: '请填作废原因' };
  return { ok: true, body: { entryId: entry.entryId, revision: entry.current.revision, reason: text } };
}

export function rebateLedgerQuery(account: RebateAccountKey, hash: string | null, period: { from: number; to: number } | null, before: number | null = null): string {
  const params = new URLSearchParams({ account });
  if (hash) params.set('hash', hash);
  if (period) { params.set('from', String(period.from)); params.set('to', String(period.to)); }
  if (before !== null) params.set('before', String(before));
  return `${REBATE_LEDGER_PATH}?${params.toString()}`;
}

/** 页面当前查看的账户、账户代次（null 表示该账户当前代次）、结算期与列表翻页位置。 */
export interface RebateSelection { account: RebateAccountKey; hash: string | null; period: { from: number; to: number } | null; before: number | null }
export const rebateSelectionPath = (selection: RebateSelection) => rebateLedgerQuery(selection.account, selection.hash, selection.period, selection.before);

export type RebateWriteOutcome = { apply: true; selection: RebateSelection; path: string } | { apply: false; notice: string };
/**
 * 写入应答怎么用到页面：请求发出时锁定账户与代次，应答回来时用户已切到别的账户或代次，就只提示、不切换也不覆盖当前显示。
 * 否则应答里的视图直接成为新选择的数据（列表回到第一页），不再额外读取。
 */
export function rebateWriteOutcome(locked: { account: RebateAccountKey; hash: string }, current: RebateSelection, view: RebateLedgerView): RebateWriteOutcome {
  const label = REBATE_ACCOUNTS.find(item => item.id === locked.account)?.label ?? locked.account;
  const sameHash = current.hash === null ? view.currentHash === locked.hash : current.hash === locked.hash;
  if (current.account !== locked.account || !sameHash || view.account !== locked.account || view.accountHash !== locked.hash) {
    return { apply: false, notice: `已保存到「${label}」代次 ${locked.hash.slice(0, 8)}；当前显示的是别的账户或代次，未切换` };
  }
  const selection: RebateSelection = {
    account: view.account,
    hash: current.hash === null && view.accountHash === view.currentHash ? null : view.accountHash,
    period: view.detail ? { from: view.detail.from, to: view.detail.to } : null,
    before: null,
  };
  return { apply: true, selection, path: rebateSelectionPath(selection) };
}

/** 导出单个结算期：金额与价格保留录入原文和原始币种，附带两种换算口径与每条记录的全部修订。 */
export function rebateExport(view: RebateLedgerView, detail: RebatePeriodView) {
  return {
    kind: 'rebate-ledger-period', version: 1, exportedAt: new Date(view.now).toISOString(),
    account: detail.account, accountHash: detail.accountHash,
    period: { from: detail.from, to: detail.to, fromIso: new Date(detail.from).toISOString(), toIso: new Date(detail.to).toISOString(), toExclusive: true },
    rates: view.rates, tolerance: view.tolerance,
    status: detail.status, basis: detail.basis, boundBasis: detail.boundBasis, basisChanged: detail.basisChanged,
    expectedTotalUsd: detail.expectedTotalUsd, receivedTotalUsd: detail.receivedTotalUsd,
    actualNetCostUsd: detail.actualNetCostUsd, actualNetCostBps: detail.actualNetCostBps, netCostReasons: detail.netCostReasons,
    sources: (['self', 'referrer'] as const).map(source => {
      const item = detail.sources[source];
      return {
        source, rate: item.rate, status: item.status, reasons: item.reasons, warnings: item.warnings,
        expectedUsdAtTrade: item.expectedUsd, expectedObservedUsd: item.expectedObservedUsd,
        tradeHypePriceUsd: item.tradeHypePriceUsd, expectedHypeAtTrade: item.expectedHypeAtTrade,
        receivedUsdAtPayout: item.receivedUsd, receivedByAsset: item.byAsset, diffUsd: item.diffUsd, diffHypeAtTrade: item.diffHypeAtTrade, toleranceUsd: item.toleranceUsd,
        entries: item.entries.map(entry => ({ entryId: entry.entryId, voided: entry.voided, history: entry.history })),
      };
    }),
  };
}
export const rebateExportName = (detail: RebatePeriodView) =>
  `rebate-ledger-${detail.account}-${detail.accountHash.slice(0, 8)}-${new Date(detail.from).toISOString().slice(0, 10)}-${new Date(detail.to).toISOString().slice(0, 10)}.json`;
