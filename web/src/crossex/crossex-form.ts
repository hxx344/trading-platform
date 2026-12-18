import type { Account, Plan, Preview, ShortVenue, State, Venue } from '../../../src/crossex/types.ts';
import type { CostUnavailableReason, FeeSummary } from '../../../src/crossex/history.ts';
import { computePricing, evaluatePricing, leverageCheck, qtyForAmount, type PricingBase } from '../../../src/crossex/pricing.ts';
import Decimal from '../../../src/vendor/decimal.mjs';

export const VENUE: Record<Venue, string> = { GATE: 'Gate', BINANCE: 'Binance', OKX: 'OKX' };
export const STATE_PATH = (short: ShortVenue, history = true) => '/api/crossex/state?short=' + short + (history ? '' : '&history=0');

// Exact matches only. A proxy's response may contain reflected input. Keep only our own hint
// until submitDomainTrade resolves this specific original as rejected.
const refusalHints = new Map([
  ['账户连接版本已变化，请刷新后重新确认', '连接已更新，请刷新并重新确认账户。'],
  ['仅可更换同一 UID 的凭据', '请使用当前 UID 的密钥。'],
  ['专用账户须无 KORU 持仓', '请先核对专用账户中的 KORU 持仓。'],
  ['KORU 仍有挂单，请先核对', '请先核对 KORU 挂单。'],
  ['实际持仓与本模块成交不符，禁止操作外部仓位', '实际持仓与本模块记录不一致，请先核对。'],
  ['两腿持仓不匹配，请核对空腿场所及残腿', '两腿持仓不匹配，请核对空腿场所或先处理残腿。'],
  ['实际持仓与本次开仓进度不一致', '实际持仓与本次开仓进度不一致，请刷新核对。'],
  ['持仓状态已变化，请重新预览', '持仓状态已变化，请重新预览。'],
  ['账户或剩余股数已变化，请重新核对', '账户或剩余股数已变，请重新核对。'],
  ['暂停后任务已变化，请重新确认继续执行', '暂停后任务已更新，请核实最新进度再继续。'],
  ['当前杠杆已变化，请重新核对', '当前杠杆已变，请核对最新倍数。'],
  ['实际杠杆已变化，请重新核对', '杠杆读数已变，请重新核对。'],
  ['预览失效，请重新核对账户和计划', '预览已失效，请重新预览。'],
  ['等待当前批次完成', '请等待当前批次完成再核对。'],
  ['成交或任务刚有变化，请等待至少 10 秒再交接', '请在最后一次任务变化 10 秒后再交接。'],
  ['尚未核实三个合约全部平仓', '请核实三个合约是否已全部平仓。'],
  ['无法完整证明原委托未创建，请保留原号并继续核对', '委托查无证据不足，请继续核对原号。'],
  ['委托结果未确认，请按原编号核对，未重发', '委托结果仍未确认，请继续核对原号。'],
]);
for (const message of [
  '账户、任务或持仓已变化，请重新确认杠杆', '请先切换到目标合约对应的空腿行情', '账户现场已过期，请重新核对',
  '合约规则或风险档位缺失或过期', '标记价缺失或过期', '账户保证金率不足，暂不能带仓调整杠杆', '实际持仓超出风险档位',
  '目标杠杆须为 1 至 999 的整数', '当前杠杆无效，请重新核对', '目标杠杆超过当前风险档位上限', '可用保证金不足以降低杠杆',
  '持仓杠杆上限无效，请刷新后核对',
]) refusalHints.set(message, message + '。');
export function refusalHint(status: number, code: string | undefined, text: string) {
  return status === 409 && code === 'precondition_failed' ? refusalHints.get(text) : undefined;
}

export function confirmedRefusal(requestId: string, hint: string | undefined, error: unknown) {
  // resolveOriginal emits this exact message only for a rejected receipt. Any other outcome
  // (including a missing or mismatched receipt) must retain the domain's recovery prompt.
  return hint && error instanceof Error && error.message === '原请求 ' + requestId + ' 已被拒绝，未派发。'
    ? error.message + hint : null;
}
export type Draft = Omit<Plan, 'intervalSec' | 'mode'> & {
  mode: NonNullable<Plan['mode']>;
  unit: 'quantity' | 'amount';
  amount: string;
  timed: boolean;
  intervalSec: string;
};

export const DEFAULT_DRAFT: Draft = {
  action: 'open', short: 'BINANCE', mode: 'fok', unit: 'amount', amount: '500000', qty: '',
  timed: true, slice: '1000', intervalSec: '60', spreadBps: '0', slippageBps: '10',
  capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
};

export function matchedBase(owned: State['owned'], short: ShortVenue): string | null {
  const long = new Decimal(owned.GATE);
  const hedge = new Decimal(owned[short]).negated();
  const other = new Decimal(owned[short === 'BINANCE' ? 'OKX' : 'BINANCE']);
  return long.gte(0) && hedge.eq(long) && other.isZero() ? long.toFixed() : null;
}

export function availableToClose(state: Pick<State, 'owned'>, short: ShortVenue) {
  const base = matchedBase(state.owned, short);
  return base && new Decimal(base).gt(0) ? base : '';
}

export function ownershipError(state: State, plan: Plan) {
  const { account, owned } = state;
  if (!account) return null;
  for (const venue of Object.keys(VENUE) as Venue[]) {
    if (!new Decimal(account.positions[venue]).eq(owned[venue])) return '实仓与本模块持仓不符，请先核对';
  }
  const base = matchedBase(owned, plan.short);
  if (plan.action === 'open') {
    if (base !== null) return null;
    const other: ShortVenue = plan.short === 'BINANCE' ? 'OKX' : 'BINANCE';
    if (availableToClose(state, other)) {
      return '当前持有 ' + VENUE[other] + ' 空腿持仓，请切回 ' + VENUE[other] + ' 或先平仓';
    }
    return '两腿持仓不匹配，请核对空腿场所及残腿';
  }
  if (!base || new Decimal(plan.qty).gt(base)) return '超出本模块可平股数';
  return null;
}

export function leverageBarrier(state: State, now: number) {
  const { account, leverageBlocked, revision } = state;
  // The executor checks ownership, residuals and outstanding jobs/orders on this exact revision.
  if (leverageBlocked !== null || !Number.isSafeInteger(revision) || revision < 0) {
    return leverageBlocked || '尚未核实账户和任务，请刷新';
  }
  if (!account?.uid || state.accountError) return '等待有效的账户快照';
  if (!Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000) return '账户现场已过期，请重新核对';
  return null;
}

export function leverageDraft(state: State, venue: Venue, target: string, now: number) {
  const { account, market, revision } = state;
  const blocked = state.pendingLeverage ? '请先核实上次杠杆调整' : leverageBarrier(state, now);
  if (!account || blocked) return { error: blocked, detail: '', request: null };
  const expectedPosition = account.positions[venue], expectedLeverage = account.leverage[venue];
  // A flat, unselected short has no quote on this page. Keep its original server-side tier check.
  const offscreen = venue !== 'GATE' && venue !== market.short.venue && new Decimal(expectedPosition).isZero();
  const check = offscreen
    ? { error: /^[1-9]\d{0,2}$/.test(target) ? null : '目标杠杆须为 1 至 999 的整数', maxLeverage: null, additionalIM: null }
    : leverageCheck(market, account, venue, target, now);
  const error = check.error ?? (expectedLeverage === target ? '目标倍数与当前杠杆相同' : null);
  const detail = [
    offscreen ? '空仓，提交时核对首档上限' : check.maxLeverage && '当前档位上限 ' + check.maxLeverage + '×',
    check.additionalIM && check.additionalIM !== '0' &&
      '预计新增初始保证金 ' + new Decimal(check.additionalIM).toDecimalPlaces(4, Decimal.ROUND_CEIL).toFixed() + ' USDT',
  ].filter(Boolean).join(' · ');
  const request = error ? null : { venue, leverage: target, uid: account.uid, expectedLeverage, expectedPosition, revision,
    ...(account.positionVersion && { positionVersion: account.positionVersion }) };
  return { error, detail, request };
}

export function canSettleLeverage(state: State, now: number) {
  const { pendingLeverage, account } = state;
  return !!pendingLeverage && !!account && !leverageBarrier(state, now) &&
    account.at >= pendingLeverage.requestedAt + 120000 &&
    !!account.leverage[pendingLeverage.venue];
}

export function canArchiveMissing(state: State, now: number) {
  const { job, account, absentAfter } = state;
  return job?.status === 'review' && job.plan?.mode !== 'rpi' && !job.ioc && !!job.pending &&
    (!job.pending.tif || job.pending.tif === 'FOK') && Number.isFinite(absentAfter) && absentAfter !== null &&
    !state.pendingId && !state.pendingPositive && !state.pendingConflict && state.pendingFill === '0' &&
    now >= absentAfter && now < absentAfter - 120000 + 86400000 &&
    !!account && !state.accountError && now >= account.at && now < account.at + 6000 && account.openOrders.length === 0 &&
    (Object.keys(VENUE) as Venue[]).every(v => new Decimal(account.positions[v]).isZero());
}

/** Only a synchronized, reconciled pair can describe the next batch of this exact job. */
export function computeRemainingMargin(state: State): { qty: string; base: PricingBase } | null {
  const { job, account, market } = state;
  if (!job || job.plan.action !== 'open' || !['running', 'paused'].includes(job.status) ||
      job.pending || job.ioc || !account || state.accountError || market.short.venue !== job.plan.short ||
      ownershipError(state, job.plan)) return null;
  return {
    qty: new Decimal(job.plan.qty).minus(job.done).toFixed(),
    base: computePricing(market, job.plan, account, job.done, job.startOwned ?? '0'),
  };
}

export function checkRemainingMargin(
  computed: { qty: string; base: PricingBase } | null,
  state: State,
  now: number,
): { qty: string; margin: string } | null {
  if (!computed || !state.account) return null;
  const pricing = evaluatePricing(computed.base, state.market, state.account, now);
  if (pricing.expiresAt <= now || (pricing.errors.length && !pricing.waitForSpread) || !pricing.requiredMargin) return null;
  return { qty: computed.qty, margin: pricing.requiredMargin };
}

export function remainingMargin(state: State, now: number) {
  return checkRemainingMargin(computeRemainingMargin(state), state, now);
}

const CREDENTIAL_PATTERN = /^[\x21-\x7e]{1,256}$/;

export function credentialsInputError(key: string, secret: string): string | null {
  const k = key.trim(), s = secret.trim();
  if (!k || !s) return '请填写 Gate API Key 和 Secret';
  if (!CREDENTIAL_PATTERN.test(k) || !CREDENTIAL_PATTERN.test(s)) return 'CrossEx API 密钥仅支持可见 ASCII 字符，长度 1 至 256';
  return null;
}

export function resumeScope(state: State, now: number) {
  const { job, account } = state;
  if (!job || job.status !== 'paused' || job.pending || job.ioc || !account?.uid || state.accountError ||
      !Number.isSafeInteger(state.revision) || state.revision < 0 ||
      !Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000 ||
      account.openOrders.length) return null;
  if (job.plan.action === 'open') {
    if (state.pendingLeverage || account.openBlocked) return null;
    const base = new Decimal(job.startOwned ?? '0');
    if (base.lt(0) || !new Decimal(state.owned.GATE).eq(base.plus(job.done))) return null;
  }
  const remaining = new Decimal(job.plan.qty).minus(job.done);
  if (!remaining.gt(0) || ownershipError(state, { ...job.plan, qty: remaining.toFixed() })) return null;
  return { uid: account.uid, remaining: remaining.toFixed(), revision: state.revision, ...confirmMode(job.plan) };
}

// Preserve the original request and receipt shape for FOK, including plans from earlier versions.
export function confirmMode(plan: Pick<Plan, 'mode'>) {
  if (plan.mode !== undefined && plan.mode !== 'fok' && plan.mode !== 'rpi') throw new Error('委托模式无效，请重新核对');
  return plan.mode === 'rpi' ? { mode: plan.mode } : {};
}

export function toClose(state: Pick<State, 'owned'>, short: ShortVenue): Partial<Draft> {
  return { action: 'close', unit: 'quantity', qty: availableToClose(state, short) };
}

function field(text: string, title: string, low: number, high?: number, integer = false) {
  const value = text.trim();
  if (!(integer ? /^\d{1,12}$/ : /^-?\d{1,12}(\.\d{1,8})?$/).test(value)) throw new Error('请填写有效的' + title);
  if (new Decimal(value).lt(low) || (high !== undefined && new Decimal(value).gt(high))) {
    throw new Error(title + (high === undefined ? '不能小于 ' + low : '须在 ' + low + ' 至 ' + high + ' 之间'));
  }
  return value;
}

export function toPlan(draft: Draft, market: State['market'], account: Account | null): Plan {
  const { action, short } = draft;
  if (market.short.venue !== short || market.gate.venue !== 'GATE') throw new Error('等待当前组合的盘口');
  const amountMode = action === 'open' && draft.unit === 'amount';
  const qty = amountMode
    ? qtyForAmount(market, field(draft.amount, '每腿参考金额', 0))
    : field(draft.qty, '每腿股数', 0);
  if (!qty || !new Decimal(qty).gt(0)) throw new Error(amountMode ? '无法折算股数，请核对标记价、步长和金额' : '每腿股数必须大于 0');
  const slice = draft.timed ? field(draft.slice, '每批上限', 0) : qty;
  if (!new Decimal(slice).gt(0)) throw new Error('每批股数必须大于 0');
  const intervalSec = draft.timed ? Number(field(draft.intervalSec, '间隔秒数', 1, 86400, true)) : 1;
  return {
    action, short, ...confirmMode(draft), qty, slice: Decimal.min(slice, qty).toFixed(), intervalSec,
    spreadBps: field(draft.spreadBps, '最低价差', -10000, 10000),
    slippageBps: field(draft.slippageBps, draft.mode === 'rpi' ? '对冲滑点上限' : '单腿滑点上限', 0, 500),
    capital: account ? DEFAULT_DRAFT.capital : field(draft.capital, '模拟本金', 0.00000001),
    gateLeverage: account?.leverage.GATE ?? field(draft.gateLeverage, 'Gate 模拟杠杆', 1, undefined, true),
    shortLeverage: account?.leverage[short] ?? field(draft.shortLeverage, '空腿模拟杠杆', 1, undefined, true),
    feeBps: field(draft.feeBps, '手续费率', 0, 10000),
    dividend: field(draft.dividend, '每股股息差', 0),
  };
}

export function num(value: string | number | undefined | null, digits = 4): string {
  if (value == null || value === '' || !Number.isFinite(Number(value))) return '—';
  return Number(value).toLocaleString('zh-CN', { maximumFractionDigits: digits });
}

export function formatDecimal(
  value: string | number | undefined | null,
  digits = 4,
  opts: { signed?: boolean; minPrecision?: number } = {},
): string {
  if (value == null || value === '') return '—';
  let d: InstanceType<typeof Decimal>;
  try { d = new Decimal(value); } catch { return '—'; }
  if (!d.isFinite()) return '—';
  if (d.isZero()) return '0';
  const abs = d.abs();
  const sign = d.isNegative() ? '-' : opts.signed ? '+' : '';
  let rounded: InstanceType<typeof Decimal>;
  if (digits > 0 && abs.lt(new Decimal(10).pow(-digits))) {
    if (-abs.e > 18) return sign + abs.toSignificantDigits(3).toExponential();
    const needed = Math.max(-abs.e + 2, opts.minPrecision ?? 0);
    rounded = d.toDecimalPlaces(Math.min(needed, 20));
    if (rounded.isZero()) return sign + abs.toSignificantDigits(3).toExponential();
  } else {
    rounded = d.toDecimalPlaces(digits);
    if (rounded.isZero()) {
      if (-abs.e > 18) return sign + abs.toSignificantDigits(3).toExponential();
      rounded = d.toDecimalPlaces(Math.min(-abs.e + 2, 20));
      if (rounded.isZero()) return sign + abs.toSignificantDigits(3).toExponential();
    }
  }
  const [intRaw, fracRaw] = rounded.abs().toFixed().split('.');
  const intPart = intRaw.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fracPart = fracRaw ? fracRaw.replace(/0+$/, '') : '';
  return sign + intPart + (fracPart ? '.' + fracPart : '');
}

export function formatFee(fee?: string | null, coin?: string | null, feeRate?: string | null): string {
  if (fee == null || fee === '') return '—';
  let d: InstanceType<typeof Decimal>;
  try { d = new Decimal(fee); } catch { return '—'; }
  if (!d.isFinite()) return '—';
  const amountText = formatDecimal(fee, 6);
  if (amountText === '—') return '—';
  const normCoin = typeof coin === 'string' ? coin.trim().toUpperCase() : '';
  const coinText = normCoin ? ' ' + normCoin : d.isZero() ? '' : ' 未知币种';
  let rateText = '';
  if (feeRate != null && feeRate !== '') {
    try {
      const rateDec = new Decimal(feeRate);
      if (rateDec.isFinite()) {
        rateText = ` (${formatDecimal(rateDec.mul(10_000).toFixed(), 2)} bp)`;
      }
    } catch { /* ignore invalid rate */ }
  }
  return amountText + coinText + rateText;
}

export function formatFeeSummary(fee: FeeSummary, emptyZero = true): string {
  const items: Array<{ text: string; negative: boolean }> = [];
  for (const [coin, amount] of Object.entries(fee.byCoin)) {
    const formatted = formatDecimal(amount, 6);
    if (formatted === '—') continue;
    if (formatted.startsWith('-')) {
      items.push({ text: `${formatted.slice(1)} ${coin}`, negative: true });
    } else {
      items.push({ text: `${formatted} ${coin}`, negative: false });
    }
  }
  if (fee.hasUnknownCoin) {
    if (fee.unknownCoinAmount !== null) {
      const formatted = formatDecimal(fee.unknownCoinAmount, 6);
      if (formatted !== '—') {
        if (formatted.startsWith('-')) {
          items.push({ text: `${formatted.slice(1)} 未知币种`, negative: true });
        } else {
          items.push({ text: `${formatted} 未知币种`, negative: false });
        }
      } else {
        items.push({ text: '未知币种', negative: false });
      }
    } else {
      items.push({ text: '未知币种', negative: false });
    }
  }
  if (!items.length) return fee.complete ? (emptyZero ? '0' : '—') : '—';
  const joined = items.map((item, idx) =>
    idx === 0
      ? (item.negative ? '-' : '') + item.text
      : (item.negative ? ' - ' : ' + ') + item.text,
  ).join('');
  return joined + (fee.complete ? '' : '（部分缺费）');
}

export function costUnavailableText(reason: CostUnavailableReason | null): string | null {
  if (reason === 'missing-fee') return '缺少部分手续费';
  if (reason === 'non-usdt-fee') return '含非 USDT 手续费';
  if (reason === 'unknown-fee-coin') return '存在未知币种手续费';
  return null;
}

export function costTone(value: string | null | undefined): 'up' | 'down' | undefined {
  if (value == null || value === '') return undefined;
  try {
    const d = new Decimal(value);
    if (!d.isFinite() || d.isZero()) return undefined;
    return d.gt(0) ? 'down' : 'up';
  } catch { return undefined; }
}

export function spreadTone(value: string | null | undefined): 'up' | 'down' | undefined {
  if (value == null || value === '') return undefined;
  try {
    const d = new Decimal(value);
    if (!d.isFinite() || d.isZero()) return undefined;
    return d.gt(0) ? 'up' : 'down';
  } catch { return undefined; }
}

export function summary(plan: Plan) {
  const opening = plan.action === 'open';
  const rpi = plan.mode === 'rpi';
  return [
    opening ? '开仓 · 买入 Gate，卖出 ' + VENUE[plan.short] : '只减平仓 · 卖出 Gate，买入 ' + VENUE[plan.short],
    rpi ? 'Gate RPI 挂单，' + VENUE[plan.short] + ' 按实际成交增量用限价 IOC 对冲' : '双腿限价 FOK',
    '每腿 ' + plan.qty + ' 股 KORU，' + (new Decimal(plan.qty).gt(plan.slice)
      ? '每批最多 ' + plan.slice + ' 股，间隔 ' + plan.intervalSec + ' 秒' : rpi ? '单批上限为总股数' : '单次委托'),
    '最低价差 ' + plan.spreadBps + ' bp，' + (rpi ? '对冲' : '单腿') + '滑点上限 ' + plan.slippageBps + ' bp',
  ].join('\n');
}

export function previewLimits({ plan, pricing }: Preview) {
  const rpi = plan.mode === 'rpi';
  return '预览首批 ' + pricing.next + ' 股，Gate ' + (rpi ? 'RPI 挂单价 ' : '限价 ') + pricing.gateLimit +
    '，' + VENUE[plan.short] + (rpi ? ' IOC 保护价 ' : ' 限价 ') + pricing.shortLimit + ' USDT。';
}
