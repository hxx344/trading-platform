import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { VENUE_NAMES, VENUE_SETTLE_ASSET, type Venue } from '../../../src/contracts.ts';
import type { NativePortfolioView } from '../../../src/dual-leg/native-portfolio.ts';
import { api, ApiError, writeTradeRequest } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { acceptedJobText, executeOrderConfirm, executeOrderPreview, leaveOrderPreview, type OrderConfirmMessage } from '../dual-leg/order-confirm.ts';
import type { OilConfirmResult } from '../dual-leg/oil-types.ts';
import { previewCountdown } from '../dual-leg/dual-leg-form-shared.ts';
import { useCoarseNow } from '../use-live-resource.ts';
import { advanceServerNow } from './native-spread-form.ts';
import { makeSingleOrder, singleDescription, singleIssue, singleTitle, verifySingle, type SingleDraft, type SinglePreview } from './single-order-form.ts';

export function NativeSingleOrder({ draft, portfolio, stale, live, captureNative, onBusyChange, onClose, onRefresh, onExpired }: {
  draft: SingleDraft; portfolio: NativePortfolioView; stale: boolean; live: boolean;
  captureNative?: () => () => boolean; onBusyChange?: (busy: boolean) => void;
  onClose(): void; onRefresh(): void; onExpired(): void;
}) {
  const { method, row } = draft;
  const title = singleTitle(method), add = method === 'add';
  const [quantity, setQuantity] = useState(row.quantity), [bps, setBps] = useState('20');
  const [target, setTarget] = useState<Venue>(add ? row.single!.targets[0]! : row.venue);
  const [plan, setPlan] = useState<SinglePreview | null>(null);
  const [busy, setBusy] = useState(false), [confirming, setConfirming] = useState(false), [unanswered, setUnanswered] = useState<string | null>(null);
  const [message, setMessage] = useState<OrderConfirmMessage | null>(null);
  const current = useRef<string | undefined>(undefined), controller = useRef({ busy: false, seq: 0 }), version = useRef(0);
  const previewAbort = useRef<AbortController | null>(null);
  const anchorRef = useRef({ serverNow: portfolio.now, localAt: Date.now() });
  if (anchorRef.current.serverNow !== portfolio.now) {
    anchorRef.current = { serverNow: portfolio.now, localAt: Date.now() };
  }
  const localNow = useCoarseNow(1_000, plan?.expiresAt);
  const now = advanceServerNow(anchorRef.current.serverNow, anchorRef.current.localAt, localNow);
  const readServerNow = () => advanceServerNow(anchorRef.current.serverNow, anchorRef.current.localAt, Date.now());
  const panel = useRef<HTMLElement>(null);
  const issue = singleIssue(draft, portfolio, stale);
  const clock = plan && previewCountdown(plan.expiresAt, now);
  const dialog = useDialogGuard();
  const pending = !!unanswered && unanswered === plan?.id;
  useLayoutEffect(() => { onBusyChange?.(confirming); }, [confirming, onBusyChange]);
  useEffect(() => () => {
    previewAbort.current?.abort();
    onBusyChange?.(false);
  }, [onBusyChange]);
  useLayoutEffect(() => {
    version.current++;
    if (issue && !controller.current.busy && !unanswered) setPlan(null);
  }, [issue, unanswered]);
  useLayoutEffect(() => {
    current.current = pending || (!issue && !clock?.expired) ? plan?.id : undefined;
  });
  useEffect(() => { panel.current?.focus({ preventScroll: true }); panel.current?.scrollIntoView({ block: 'center' }); }, []);
  async function preview() {
    const nativeHere = captureNative?.();
    if (nativeHere && !nativeHere()) return;
    previewAbort.current?.abort();
    const abort = new AbortController();
    previewAbort.current = abort;
    await executeOrderPreview({ controller: controller.current, dialog, getFormVersion: () => version.current, setBusy, setPreview: setPlan, setMessage,
      async run() {
        const body = makeSingleOrder(draft, target, quantity, bps);
        try {
          const response = await api<SinglePreview>('/api/native-spread/preview', { body, signal: abort.signal });
          if (nativeHere && !nativeHere()) throw new Error('原生交易状态已变化，请重新预览');
          return verifySingle(response, body.single, row, portfolio.accounts.find(a => a.venue === target)?.accountId);
        } catch (error) {
          if (error instanceof ApiError && error.status === 401) onExpired();
          throw error;
        } finally {
          if (previewAbort.current === abort) previewAbort.current = null;
        }
      },
    });
  }
  const source = `${VENUE_NAMES[row.venue]} ${row.accountId} · ${row.quoteCurrency} 结算 · ${row.side === 'long' ? '多仓' : '空仓'}未配平 ${row.quantity} ${row.base}`;
  async function confirm(preview: SinglePreview) {
    const origin = location.hash;
    const nativeHere = captureNative?.();
    await executeOrderConfirm({
      previewId: preview.id, confirmTitle: '确认' + title, confirmText: (live ? '实盘账户。' : '模拟账户。') + source + '。\n' + singleDescription(preview, row),
      dialog, slot: 'native-single-confirm', label: title, operation: 'confirm', isBusy: () => controller.current.busy,
      setBusy(value) { controller.current.busy = value; setBusy(value); setConfirming(value); }, currentPreviewId: () => current.current,
      send: requestId => writeTradeRequest<OilConfirmResult>('/api/confirm', { previewId: preview.id, requestId, confirmLive: true }, {
        canReplay: () => dialog.isAlive() && location.hash === origin && (!nativeHere || nativeHere())
          && current.current === preview.id && readServerNow() < preview.expiresAt,
      }),
      formatAccepted: result => acceptedJobText(result, title, '下方'), onAccepted: () => {}, clearPreview: () => setPlan(null),
      setUnanswered, setMessage,
    });
    if (dialog.isAlive()) onRefresh();
  }
  const reset = (close: boolean) => leaveOrderPreview({ dialog, isBusy: () => controller.current.busy, currentPreviewId: () => plan?.id,
    unansweredId: unanswered, onClear() { setPlan(null); setUnanswered(null); setMessage(null); if (close) onClose(); } });
  return <section className="execution-job" aria-label={title} tabIndex={-1} ref={panel}>
    <header><div><h3>{title} · {row.symbol}</h3><p>{source}</p></div></header>
    <div className="execution-builder">
    {!plan && message?.tone !== 'ok' && !issue && <div className="ns-form-grid">
      {add && <label className="execution-choice ns-span-all">补齐交易所 · {row.side === 'long' ? '卖出开空' : '买入开多'}
        <select disabled={busy || !!draft.pairId} value={target} onChange={event => setTarget(event.target.value as Venue)}>
          {row.single!.targets.map(venue => <option key={venue} value={venue}>{VENUE_NAMES[venue]} · {portfolio.accounts.find(a => a.venue === venue)?.accountId} · {VENUE_SETTLE_ASSET[venue]} 结算</option>)}
        </select>
      </label>}
      {add && row.quoteCurrency !== VENUE_SETTLE_ASSET[target] && <p className="ns-span-all">跨币补齐只按标的数量配平，不换汇。</p>}
      <label className="execution-choice">单腿数量（{row.base}）<input inputMode="decimal" value={quantity} disabled={busy} onChange={e => setQuantity(e.target.value)} /></label>
      <label className="execution-choice">价格保护（基点）<input inputMode="numeric" value={bps} disabled={busy} onChange={e => setBps(e.target.value)} /></label>
    </div>}
    {plan && <p className="execution-message">{singleDescription(plan, row)}{pending ? '原请求待核对' : clock?.text}</p>}
    {message && <p className={message.tone === 'err' ? 'execution-message warning' : 'execution-message'} role="status">{message.text}</p>}
    {issue && message?.tone !== 'ok' && !pending && <p className="execution-message warning" role="alert">{issue}</p>}
    <div className="execution-actions">
      {plan ? <>
        <button className="button primary" type="button" disabled={busy || !pending && (!!issue || clock?.expired)} onClick={() => void confirm(plan)}>{pending ? '核对原请求' : '确认' + title}</button>
        <button className="button secondary" type="button" disabled={busy} onClick={() => void reset(false)}>返回修改</button>
      </> : !issue && message?.tone !== 'ok' && <button className="button primary" type="button" disabled={busy} onClick={() => void preview()}>预览{title}</button>}
      <button className="button secondary" type="button" disabled={busy} onClick={() => void reset(true)}>关闭单腿操作</button>
    </div>
    </div>
  </section>;
}
