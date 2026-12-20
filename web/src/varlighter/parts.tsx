// DEX 价差页共用的小部件：指标卡、标记、写操作状态、价差走势图与累计盈亏图。
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { StepUpCancelledError, StepUpUnavailableError } from '../shared/step-up-client.ts';
import { SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import { niceAxis } from '../svg-plot-geometry.ts';
import { formatCurrencyAmount, signedCurrencyAmount, signedUsd } from './varlighter-form.ts';

export function Metric({ label, value, foot, tone = '', accent = false }: { label: ReactNode; value: ReactNode; foot?: ReactNode; tone?: string; /** 需要注意的读数：整张卡用强调色 */ accent?: boolean }) {
  return <div className={accent ? 'vl-metric accent' : 'vl-metric'}><span>{label}</span><strong className={tone ? `vl-${tone}` : undefined}>{value}</strong>{foot ? <small>{foot}</small> : null}</div>;
}
export function Badge({ tone = '', children }: { tone?: 'ok' | 'warn' | 'bad' | 'info' | ''; children: ReactNode }) {
  return <span className={`vl-badge${tone ? ` ${tone}` : ''}`}>{children}</span>;
}

export type WriteMessage = { tone: 'success' | 'error' | 'warning'; text: string };
/** 一次只跑一个写操作；有 HTTP 状态的失败是服务端的明确答复，没有状态的（超时、断网）提示结果未知、刷新核对。 */
export function useWrite() {
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<WriteMessage | null>(null);
  const busyRef = useRef<string | null>(null);
  const run = useCallback(async <T,>(key: string, send: () => Promise<T>, done: (result: T) => string | WriteMessage): Promise<T | null> => {
    if (busyRef.current !== null) return null;
    busyRef.current = key; setBusy(key); setMessage(null);
    try {
      const result = await send();
      const feedback = done(result);
      setMessage(typeof feedback === 'string' ? { tone: 'success', text: feedback } : feedback);
      return result;
    } catch (error) {
      if (error instanceof ApiError) setMessage({ tone: 'error', text: error.message });
      else if (error instanceof StepUpCancelledError || error instanceof StepUpUnavailableError) setMessage({ tone: 'warning', text: error.message });
      else setMessage({ tone: 'warning', text: `${error instanceof Error ? error.message : String(error)}（结果未知，请刷新核对）` });
      return null;
    } finally { busyRef.current = null; setBusy(null); }
  }, []);
  const clear = useCallback(() => setMessage(null), []);
  return { busy, busyRef, message, run, clear };
}

export interface GuardedRunOptions<T> {
  key: string;
  canRun?: () => boolean;
  confirm?: { message: string; title: string; confirmLabel: string; tone?: 'danger' | 'default' };
  afterConfirm?: () => boolean;
  send: () => Promise<T>;
  done: (result: T) => string | WriteMessage;
}

/** 组合 useDialogGuard + useWrite 的确认防重入执行器：自动校验 busyRef、组件存活与确认前后状态守卫。 */
export function useGuardedWrite() {
  const dialog = useDialogGuard();
  const write = useWrite();
  const { confirm: askConfirm, isAlive } = dialog;
  const { busyRef, run } = write;
  const confirmAndRun = useCallback(async <T,>(opts: GuardedRunOptions<T>): Promise<T | null> => {
    if (busyRef.current !== null || (opts.canRun && !opts.canRun())) return null;
    if (opts.confirm) {
      const { message, ...dialogOpts } = opts.confirm;
      if (!await askConfirm(message, dialogOpts)) return null;
      if (!isAlive() || busyRef.current !== null) return null;
      if (opts.afterConfirm && !opts.afterConfirm()) return null;
    }
    return run(opts.key, opts.send, opts.done);
  }, [askConfirm, isAlive, busyRef, run]);
  return { ...write, dialog, confirmAndRun };
}

const MARGIN = { top: 12, right: 56, bottom: 30 };
export const timeTick = (span: number) => (time: number): string => {
  const date = new Date(time);
  if (span <= 2 * 86_400_000) return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return `${date.getMonth() + 1}/${date.getDate()}`;
};
export const stampText = (time: number) => new Date(time).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
/** 成交时间精确到毫秒，例如 11/27 23:21:05.123。 */
export const stampMsText = (time: number) => new Date(time).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 });


function finiteMinMax(values: readonly (number | null)[], includeZero: boolean): { min: number; max: number; count: number } {
  let min = includeZero ? 0 : Infinity;
  let max = includeZero ? 0 : -Infinity;
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v !== null && Number.isFinite(v)) {
      if (v < min) min = v;
      if (v > max) max = v;
      count++;
    }
  }
  return { min, max, count };
}

const EQUITY_LAYERS: PlotLayer[] = [{ kind: 'line', key: 'net', color: 'var(--accent)', width: 1.75, active: true, step: true }];
/** 累计净盈亏（每笔平仓后的值，按平仓时刻跳变）。 */
export function EquityChart({ points, label }: { points: readonly { t: number; net: number }[]; label: string }) {
  const rows = useMemo(() => points.map(point => ({ time: point.t, net: point.net })), [points]);
  if (rows.length < 2) return null;
  const from = rows[0]!.time, to = rows.at(-1)!.time;
  const bounds = finiteMinMax(rows.map(row => row.net), true);
  if (bounds.count < 2) return null;
  const axis = niceAxis(bounds.min, bounds.max);
  // 刻度间隔小于 1 美元时带小数，否则小额盈亏会显示成一排 $0。
  const step = axis.ticks.length > 1 ? Math.abs(axis.ticks[1]! - axis.ticks[0]!) : 1;
  const digits = step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
  return <SvgPlot rows={rows} xDomain={[from, to > from ? to : from + 60_000]} yDomain={axis.domain} yTicks={axis.ticks} yTick={value => signedUsd(Math.abs(value) < step / 1e6 ? 0 : value, digits)} xTick={timeTick(to - from)}
    layers={EQUITY_LAYERS} references={[{ y: 0, color: 'var(--surface-6)' }]} margin={MARGIN} height={200} label={label}
    tooltip={row => { const item = row as { time: number; net: number }; return <div className="vl-tip"><b>{stampText(item.time)}</b><span>累计净盈亏</span><span>{signedUsd(item.net)}</span></div>; }} />;
}

const VALUE_LAYERS: PlotLayer[] = [{ kind: 'line', key: 'value', color: 'var(--accent)', width: 1.75, active: true }];
const CURRENCY_MARGIN = { top: 12, right: 104, bottom: 30 };
/** 账户权益或交易所盈亏走势（资产页签）。value 为 null 的点是缺测，曲线在那里断开；zeroRef 时纵轴含 0 并画零线。 */
export function AccountLineChart({ points, label, valueLabel, currency, zeroRef = false }: {
  points: readonly { t: number; value: number | null }[];
  label: string;
  valueLabel: string;
  currency: string;
  zeroRef?: boolean;
}) {
  const rows = useMemo(() => points.map(point => ({ time: point.t, value: point.value })), [points]);
  const bounds = finiteMinMax(rows.map(row => row.value), zeroRef);
  if (rows.length < 2 || bounds.count < 2) return null;
  const from = rows[0]!.time, to = rows.at(-1)!.time;
  const axis = niceAxis(bounds.min, bounds.max);
  const step = axis.ticks.length > 1 ? Math.abs(axis.ticks[1]! - axis.ticks[0]!) : 1;
  const digits = step >= 10 ? 0 : step >= 1 ? 1 : 2;
  const format = zeroRef ? signedCurrencyAmount : formatCurrencyAmount;
  return <SvgPlot rows={rows} xDomain={[from, to > from ? to : from + 60_000]} yDomain={axis.domain} yTicks={axis.ticks}
    yTick={value => format(Math.abs(value) < step / 1e6 ? 0 : value, currency, digits)} xTick={timeTick(to - from)}
    layers={VALUE_LAYERS} references={zeroRef ? [{ y: 0, color: 'var(--surface-6)' }] : []} margin={CURRENCY_MARGIN} height={200} label={label}
    tooltip={row => { const item = row as { time: number; value: number | null }; return <div className="vl-tip"><b>{stampText(item.time)}</b><span>{valueLabel}</span><span>{item.value === null ? '缺测' : format(item.value, currency)}</span></div>; }} />;
}
