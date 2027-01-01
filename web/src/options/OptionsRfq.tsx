import { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { sha256 } from 'ethers/crypto';
import { api, ApiError } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import {
  isRfqExecutionPending, money, monotonicNow, optionsReadProblem, quantityText, quoteFingerprint, quoteSecondsLeft, RFQ_PATH, rfqCancelProblem, rfqCreateBody, rfqCreateProblem, rfqEstimatedServerNow, rfqExecuteBody, rfqOpen, rfqStrategyLabel, signedMoney, utcTime,
} from './options-form.ts';
import type { DeskStrategyMode, PaneRefreshRef, RfqAccepted, RfqQuote, RfqStatus, RfqView } from './options-types.ts';
import { tradeRequestWritePath } from '../../../src/trade-request.ts';
import { confirmedDomainTrade, hasPendingDomainTrade, scopedStopQuestion, submitDomainTrade } from '../domain-trade-requests.ts';
import { startCoarseClock, useLiveResource } from '../use-live-resource.ts';
import { EvidenceReview } from './OptionsShared.tsx';

// 组合询价 (G2c) follows the workbench Greeks page's RFQ tab (modules/greeks/app/static/index.html and app.js renderRfq,
// 2f0593d): status, create and cancel, the RFQ's id, type, expiry and quote count, then each market maker's quote
// against the chain with the estimated fee, and a confirmation bound to the quote's contents. The server keeps one RFQ,
// checks a quote again before sending it, and turns a fill into an opening tracked like the desk's (src/options/rfq.ts).

const OPEN_MS = 2_000;
const IDLE_MS = 5_000;
const READ_TIMEOUT_MS = 10_000;
// An execute reads the quote and the market again and records the margin baseline before it sends (each call up to 25 s on
// the server), so the page waits longer than for the desk's writes before calling the outcome unknown.
const WRITE_TIMEOUT_MS = 90_000;
const CREATE_CONFIRM = (label: string, quantity: string) => `向 Bybit 做市商发起主网询价：${label} · 每腿 ${quantity} BTC。\n询价本身不成交，执行某个报价才会整组成交。确认发起？`;
const CANCEL_CONFIRM = '取消询价后所有报价失效；已提交执行的报价不能撤回。确认取消？';
const UNKNOWN_CREATE = '询价创建结果未知：服务可能已经记下这笔询价并会向交易所核对，状态以本页为准；不要换参数重发。';
const UNKNOWN_EXECUTE = '执行结果未知：报价可能已提交。可关闭对话框，在交易回执中按原编号查询。';
const LEAVE_UNANSWERED_EXECUTE = '上一笔报价执行结果未知，请求可能已被交易所受理。关闭后请先在上方「交易回执」或本页核对状态，切勿重复选择其它报价。确定关闭？';
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
const signed = (value: number | null, digits = 4): string => value === null ? '--' : `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`;
const diffClass = (value: number | null): string => value === null ? '' : value >= 0 ? 'rfq-diff-positive' : 'rfq-diff-negative';
const sideText = (side: 'Buy' | 'Sell'): string => side === 'Sell' ? '卖出' : '买入';
const rfqKey = (rfq: { linkId: string; status: string }): string => `${rfq.linkId}|${rfq.status}`;
const SENT_TEXT: Partial<Record<RfqStatus, string>> = { Filled: '已成交', PendingFill: '等待成交', ExecutionUnknown: '执行结果待核对' };
const RFQ_STATUSES: readonly RfqStatus[] = ['CreationUnknown', 'ExecutionUnknown', 'CancelUnknown', 'Active', 'PendingFill', 'Filled', 'Canceled', 'Expired', 'Failed'];
const acceptsRfq = (answer: RfqAccepted) => typeof answer?.linkId === 'string' && /^tporfq[0-9a-z]{8,16}$/i.test(answer.linkId)
  && answer.linkId === `tporfq${answer.taskId}` && (answer.rfqId === null || typeof answer.rfqId === 'string')
  && (answer.error === null || typeof answer.error === 'string') && RFQ_STATUSES.includes(answer.status);
const quoteGeneration = (rfqId: string, view: RfqView) => JSON.stringify(view.quotes.map(quote => quoteFingerprint(rfqId, quote)).sort());

interface Selected { rfqId: string; quote: RfqQuote; fingerprint: string }
interface TimedRfqView { view: RfqView; startedMonoMs: number }

function QuoteCard({ quote, view, serverNowMs, disabled, onExecute }: { quote: RfqQuote; view: RfqView; serverNowMs: number | null; disabled: string | null; onExecute: (quote: RfqQuote) => void }) {
  const rfq = view.rfq!;
  const left = serverNowMs !== null ? quoteSecondsLeft(quote, serverNowMs) : 0;
  const expiredReason = left <= 0 ? '该报价已过期' : null;
  const reason = disabled ?? expiredReason ?? quote.problem;
  const fee = `预估费率 ${(rfq.feeContext.feeRate * 100).toFixed(3)}% · 单腿上限 ${(rfq.feeContext.feeCapPct * 100).toFixed(0)}%`;
  return <div className="rfq-quote">
    <div><strong>{quote.deskCode || '做市商'} · {quote.covered}/{quote.total} 腿</strong><span>{quote.status || '--'} · 到期 {utcTime(quote.expiresAt).slice(6)} UTC · 剩 {left} 秒</span></div>
    <div className="rfq-quote-values">
      <span>报价净额 {signedMoney(quote.netUsd)}</span>
      <span className={diffClass(quote.diffUsd)}>链净额差 {signed(quote.diffUsd)}</span>
      <span className="rfq-fee">预估手续费 {money(quote.feeUsd)} <small>{fee}</small></span>
      <button className="button ghost rfq-execute" type="button" disabled={reason !== null} title={reason ?? undefined} onClick={() => onExecute(quote)}>执行报价</button>
    </div>
    {reason ? <p className="execution-caveat">{reason}</p> : null}
    <div className="rfq-compare-title">本次询价 {quote.total} 腿成交方向（卖出对比 Bid1，买入对比 Ask1；差额为正表示报价优于盘口）</div>
    <div className="rfq-leg-compare">{quote.legs.map(leg => <div className="rfq-leg-row" key={leg.symbol}>
      <strong>{leg.symbol}</strong><span>{sideText(leg.side)} {leg.price === null ? '未报价' : leg.price.toFixed(4)} × {quantityText(leg.qty)}</span><span>链 {leg.chain === null ? '--' : leg.chain.toFixed(4)}</span><b className={diffClass(leg.diff)}>差额 {signed(leg.diff)}</b>
    </div>)}</div>
  </div>;
}

function ExecuteDialog({ selected, view, serverNowMs, changed, blocked, pendingUnknown, error, sending, onClose, onSubmit }: {
  selected: Selected | null; view: RfqView | null; serverNowMs: number | null; changed: boolean; blocked: string | null; pendingUnknown: boolean; error: string | null; sending: boolean; onClose: () => void; onSubmit: (selected: Selected) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  // The confirmation belongs to the contents it was given for: a new quote, or the same quote re-priced, is unconfirmed at once.
  const [confirmedFor, setConfirmedFor] = useState<string | null>(null);
  const confirmed = selected !== null && confirmedFor === selected.fingerprint;
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (selected && !element.open) element.showModal();
    if (!selected && element.open) element.close();
  }, [selected]);
  const quote = selected?.quote;
  const left = quote && serverNowMs !== null ? quoteSecondsLeft(quote, serverNowMs) : 0;
  const expired = left < 2 || blocked !== null || pendingUnknown;
  const submitBlocker = sending
    ? '正在提交报价执行'
    : pendingUnknown
      ? '上一笔执行结果待核对，请勿重复提交'
      : blocked ?? (left < 2 ? '报价即将过期或已过期，请关闭后选择新的报价' : !confirmed ? '请先勾选确认以上合约与整组报价' : null);
  const rfq = view?.rfq ?? null;
  const net = quote?.netUsd ?? null, fee = quote?.feeUsd ?? null;
  return <dialog ref={dialog} className="trade-dialog" aria-labelledby="rfqConfirmTitle" onCancel={event => { event.preventDefault(); onClose(); }}>
    {selected && quote ? <>
      <div className="dialog-head"><div><div className="kicker">确认执行报价</div><h2 id="rfqConfirmTitle">核对整组报价</h2></div><button className="link-button" type="button" onClick={onClose}>关闭</button></div>
      <p className="plan-environment">主网实盘 · {rfq ? rfqStrategyLabel(rfq.mode) : '--'} · 做市商 {quote.deskCode || '--'}</p>
      <p className="plan-expiry" role="timer" aria-live="off">{pendingUnknown ? '执行结果待核对：请求可能已被受理，请先在「交易回执」核对，切勿重复执行' : blocked ?? (left < 2 ? '报价即将过期或已过期，请关闭后选择新的报价' : `报价 ${left} 秒后过期`)}</p>
      <div id="rfqConfirmSummary">{quote.legs.map(leg => <div key={leg.symbol}>{leg.symbol} · {sideText(leg.side)} {quantityText(leg.qty)} BTC @ {leg.price === null ? '未报价' : leg.price.toFixed(4)}（链 {leg.chain === null ? '--' : leg.chain.toFixed(4)}）</div>)}</div>
      <div className="plan-amounts"><div><span>报价净额（未扣费）</span><strong>{signedMoney(net)}</strong></div><div><span>预估手续费</span><strong>{money(fee)}</strong></div><div><span>报价净额（含费）</span><strong>{signedMoney(net !== null && fee !== null ? net - fee : null)}</strong></div></div>
      <p className="loss" role="status">{error ?? (changed ? '报价内容已更新，请重新核对后再确认。' : '')}</p>
      <p className="execution-caveat">{rfq?.mode === 'short_strangle' ? '无保护腿，亏损无上限。' : ''}确认后提交本次报价，整组一次成交；服务会按报价价格再核一次风险上限与到期日。取消询价不能撤回已提交的执行。</p>
      <label className="confirm"><input type="checkbox" checked={confirmed} disabled={expired} onChange={event => setConfirmedFor(event.target.checked ? selected.fingerprint : null)} /><span>我确认以上合约、方向、数量、整组报价和风险。</span></label>
      <button className="button primary" type="button" disabled={submitBlocker !== null} title={submitBlocker ?? undefined} data-busy={sending ? '' : undefined} onClick={() => onSubmit(selected)}>{sending ? '提交中…' : '确认并执行报价'}</button>
    </> : null}
  </dialog>;
}

export function RfqPane({ strategy, quantity, onExpired, onChanged, refreshRef }: { strategy: DeskStrategyMode; quantity: string | null; onExpired: () => void; onChanged: () => void; refreshRef: PaneRefreshRef }) {
  const openRef = useRef(false);
  const readRfq = useCallback(async (signal: AbortSignal): Promise<TimedRfqView> => {
    const startedMonoMs = monotonicNow();
    const view = await api<RfqView>(RFQ_PATH, { signal, timeoutMs: READ_TIMEOUT_MS });
    return { view, startedMonoMs };
  }, []);
  const read = useLiveResource<TimedRfqView>(RFQ_PATH, { intervalMs: openRef.current ? OPEN_MS : IDLE_MS, timeoutMs: READ_TIMEOUT_MS, read: readRfq, onExpired });
  useImperativeHandle(refreshRef, () => read.refresh, [read.refresh]);
  const [, setClockTick] = useState(0);
  useEffect(() => startCoarseClock(1_000, () => setClockTick(value => value + 1)), []);
  const timed = read.data;
  const view = timed?.view ?? null;
  const viewRef = useRef(view);
  viewRef.current = view;
  openRef.current = view ? !view.finished : false;
  const rfq = view?.rfq ?? null;
  const nowMono = monotonicNow();
  // Conservative server time using monotonic elapsed time since request start (deducts full RTT, immune to wall-clock jumps).
  const serverNowMs = timed ? rfqEstimatedServerNow(timed.view.now, timed.startedMonoMs, nowMono) : null;
  const serverNowRef = useRef(serverNowMs);
  serverNowRef.current = serverNowMs;
  const [creating, setCreating] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [sending, setSending] = useState(false);
  const dialog = useDialogGuard();
  const creatingRef = useRef(false);
  const cancelingRef = useRef(false);
  const sendingRef = useRef(false);
  const leavingRef = useRef(false);
  const [selected, setSelected] = useState<Selected | null>(null);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [unansweredQuote, setUnansweredQuote] = useState<{ rfqId: string; quoteId: string } | null>(null);
  const [changed, setChanged] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  // A notice describes one RFQ state (an answer's, or the one shown when it was set); a later state replaces it.
  const statusKey = rfq ? rfqKey(rfq) : '';
  const shownKey = useRef(statusKey);
  shownKey.current = statusKey;
  const [notice, setNoticeState] = useState<{ tone: 'info' | 'error'; text: string; key: string } | null>(null);
  const setNotice = (next: { tone: 'info' | 'error'; text: string; key?: string } | null) => setNoticeState(next && { ...next, key: next.key ?? shownKey.current });
  const pendingExecute = hasPendingDomainTrade('options', 'rfq-execute', rfq?.rfqId ?? undefined);
  const executionPending = selected !== null && isRfqExecutionPending(selected.rfqId, selected.quote.quoteId, unansweredQuote, pendingExecute, rfq);

  // Keep the open confirmation on the quote as the server now shows it; a sent or vanished quote closes it unless outcome is pending/unknown (L204).
  useEffect(() => {
    // While an execute is in flight its own answer decides; the server records the choice before it sends.
    if (!selected || !view || sending) return;
    if (executionPending) {
      if (view.rfq?.rfqId === selected.rfqId && view.rfq.selectedQuoteId === selected.quote.quoteId && view.rfq.status !== 'ExecutionUnknown') {
        setUnansweredQuote(null);
        setSelected(null);
        setDialogError(null);
        setNotice({ tone: 'info', text: `报价已提交（${SENT_TEXT[view.rfq.status] ?? view.statusName ?? view.rfq.status}），成交后按开仓组合跟踪，进度见本页与“组合执行”。` });
      }
      return;
    }
    if (view.rfq?.rfqId !== selected.rfqId) { setSelected(null); return; }
    if (view.rfq.selectedQuoteId !== null) {
      setSelected(null); setDialogError(null);
      if (view.rfq.selectedQuoteId === selected.quote.quoteId) setNotice({ tone: view.rfq.status === 'ExecutionUnknown' ? 'error' : 'info', text: `报价已提交（${SENT_TEXT[view.rfq.status] ?? view.statusName ?? view.rfq.status}），成交后按开仓组合跟踪，进度见本页与“组合执行”。` });
      return;
    }
    const current = view.quotes.find(quote => quote.quoteId === selected.quote.quoteId);
    if (!current) { setSelected(null); setNotice({ tone: 'error', text: '所选报价已撤回或过期，请重新选择。' }); return; }
    const fingerprint = quoteFingerprint(selected.rfqId, current);
    if (fingerprint !== selected.fingerprint) { setSelected({ rfqId: selected.rfqId, quote: current, fingerprint }); setChanged(true); }
    else if (current !== selected.quote) setSelected({ ...selected, quote: current });
  }, [view, selected, sending, executionPending]);
  // A status other than the one the notice describes replaces it: the panel then says what happened.
  useEffect(() => { setNoticeState(current => current && current.key !== statusKey ? null : current); }, [statusKey]);

  const readIssue = optionsReadProblem({ status: read.status, error: read.error, startedMonoMs: timed?.startedMonoMs ?? null }, '组合询价', nowMono);
  const createProblem = rfqCreateProblem(view, quantity, strategy) ?? readIssue ?? (creating ? '提交中' : null);
  const open = rfqOpen(rfq);
  const cancelProblem = rfqCancelProblem({ rfq, canceling, sending, offline: read.status === 'offline' });
  const createProblemRef = useRef(createProblem);
  createProblemRef.current = createProblem;
  const executeBlocked = readIssue ?? (!open ? '询价已不在可执行状态' : sending || canceling ? '另一项操作进行中' : null);
  const executeBlockedRef = useRef(executeBlocked);
  executeBlockedRef.current = executeBlocked;

  async function create() {
    if (quantity === null || strategy === 'trend_m50' || strategy === 'manual_custom' || creatingRef.current || sendingRef.current || cancelingRef.current || createProblemRef.current !== null) return;
    creatingRef.current = true;
    let submitted = false;
    try {
      if (!await dialog.confirm(CREATE_CONFIRM(rfqStrategyLabel(strategy), quantity), { title: '创建组合询价', confirmLabel: '确认创建' })) return;
      if (!dialog.isAlive() || createProblemRef.current !== null) return;
      submitted = true;
      setCreating(true); setNotice(null);
      const result = await submitDomainTrade('options', 'rfq-create', requestId =>
        api<RfqAccepted>(tradeRequestWritePath(RFQ_PATH), { body: { ...rfqCreateBody(quantity, strategy), requestId }, timeoutMs: WRITE_TIMEOUT_MS }),
      { accepts: acceptsRfq });
      if (!dialog.isAlive() || result.state === 'cancelled') return;
      if (result.state === 'recovered') { setNotice({ tone: 'info', text: confirmedDomainTrade(result.requestId) }); return; }
      const accepted = result.value;
      const key = rfqKey(accepted);
      setNotice(accepted.status === 'Active' ? { tone: 'info', text: '询价已发出，等待做市商报价。', key }
        : accepted.status === 'CreationUnknown' ? { tone: 'error', text: accepted.error ?? '询价创建结果待核对，状态以本页为准。', key }
        : { tone: 'error', text: `询价未生效（${accepted.status}）${accepted.error ? `：${accepted.error}` : ''}`, key });
    } catch (error) {
      if (!dialog.isAlive()) return;
      setNotice({ tone: 'error', text: hasPendingDomainTrade('options', 'rfq-create') ? `${UNKNOWN_CREATE}（${errorText(error)}）` : errorText(error) });
      if (error instanceof ApiError && error.status === 401) onExpired();
    } finally {
      creatingRef.current = false;
      if (dialog.isAlive()) {
        setCreating(false);
        if (submitted) { void read.refresh(); onChanged(); }
      }
    }
  }
  async function cancel() {
    const shown = viewRef.current, seen = shown?.rfq;
    const rfqId = seen?.rfqId;
    if (!shown || !seen || !rfqId || cancelingRef.current || sendingRef.current || creatingRef.current || !rfqOpen(seen)) return;
    const generation = quoteGeneration(rfqId, shown);
    cancelingRef.current = true;
    setCanceling(true); setNotice(null);
    try {
      const result = await submitDomainTrade('options', 'rfq-cancel', requestId =>
        api<RfqAccepted>(tradeRequestWritePath(`${RFQ_PATH}/cancel`), { body: { rfqId, requestId }, timeoutMs: WRITE_TIMEOUT_MS }), {
        accepts: answer => acceptsRfq(answer) && answer.rfqId === rfqId && answer.linkId === seen.linkId,
        stop: {
          target: JSON.stringify([rfqId, seen.linkId, seen.createdAt, seen.updatedAt, sha256(new TextEncoder().encode(generation))]),
          visible: dialog.isAlive,
          current: async () => {
            const latest = await api<RfqView>(RFQ_PATH, { timeoutMs: READ_TIMEOUT_MS });
            return dialog.isAlive() && latest?.rfq?.rfqId === rfqId && latest.rfq.linkId === seen.linkId
              && latest.rfq.createdAt === seen.createdAt && latest.rfq.updatedAt === seen.updatedAt && rfqOpen(latest.rfq)
              && latest.finished === false && Array.isArray(latest.quotes) && quoteGeneration(rfqId, latest) === generation;
          },
          confirmFirst: true,
          checkFirst: true,
          confirm: original => dialog.confirm(scopedStopQuestion(original, `询价 ${rfqId}。 ${CANCEL_CONFIRM}`), {
            title: '取消询价', confirmLabel: '确认取消', tone: 'danger',
          }),
        },
      });
      if (!dialog.isAlive() || result.state === 'cancelled') return;
      if (result.state === 'recovered') { setNotice({ tone: 'info', text: confirmedDomainTrade(result.requestId) }); return; }
      const answer = result.value;
      setNotice(answer.status === 'Active' ? { tone: 'error', text: answer.error ?? '取消未生效', key: rfqKey(answer) } : { tone: 'info', text: '取消已提交，等待交易所确认。', key: rfqKey(answer) });
    } catch (error) {
      if (!dialog.isAlive()) return;
      const pending = hasPendingDomainTrade('options', 'rfq-cancel');
      setNotice({ tone: 'error', text: pending ? `取消请求未确认：${errorText(error)}；页面会继续核对状态` : errorText(error) });
      if (error instanceof ApiError && error.status === 401) onExpired();
    } finally {
      cancelingRef.current = false;
      if (dialog.isAlive()) { setCanceling(false); void read.refresh(); onChanged(); }
    }
  }
  async function execute(choice: Selected) {
    if (sendingRef.current || cancelingRef.current || creatingRef.current) return;
    if (executeBlockedRef.current) { setDialogError(executeBlockedRef.current); return; }
    const nowAtSubmit = serverNowRef.current;
    if (nowAtSubmit === null || quoteSecondsLeft(choice.quote, nowAtSubmit) < 2) {
      setDialogError('报价即将过期或已过期，请关闭后选择新的报价');
      return;
    }
    sendingRef.current = true;
    setSending(true); setDialogError(null);
    try {
      const result = await submitDomainTrade('options', 'rfq-execute', requestId =>
        api<RfqAccepted>(tradeRequestWritePath(`${RFQ_PATH}/execute`), { body: { ...rfqExecuteBody(choice.rfqId, choice.quote.quoteId), requestId }, timeoutMs: WRITE_TIMEOUT_MS }),
      { targetKey: choice.rfqId, accepts: answer => acceptsRfq(answer) && answer.rfqId === choice.rfqId });
      if (!dialog.isAlive() || result.state === 'cancelled') return;
      setUnansweredQuote(null);
      setSelected(null);
      if (result.state === 'recovered') { setNotice({ tone: 'info', text: confirmedDomainTrade(result.requestId) }); return; }
      const answer = result.value;
      if (answer.status === 'Active') setNotice({ tone: 'error', text: `报价未成交：${answer.error ?? '交易所未接受'}；可以选择其它报价。`, key: rfqKey(answer) });
      else setNotice({ tone: answer.status === 'ExecutionUnknown' ? 'error' : 'info', text: `报价已提交（${SENT_TEXT[answer.status] ?? answer.status}），成交后按开仓组合跟踪。`, key: rfqKey(answer) });
    } catch (error) {
      if (!dialog.isAlive()) return;
      const pending = hasPendingDomainTrade('options', 'rfq-execute', choice.rfqId);
      if (pending) setUnansweredQuote({ rfqId: choice.rfqId, quoteId: choice.quote.quoteId });
      setDialogError(pending ? `${UNKNOWN_EXECUTE}（${errorText(error)}）` : errorText(error));
      if (error instanceof ApiError && error.status === 401) onExpired();
    } finally {
      sendingRef.current = false;
      if (dialog.isAlive()) { setSending(false); void read.refresh(); onChanged(); }
    }
  }

  const status = read.status === 'offline' ? '已离线' : read.error ? '读取失败' : view ? view.statusName ?? '未创建' : '同步中';
  const live = rfq !== null && !view?.finished;
  const shown = rfq !== null && rfq.rfqId !== null && !(view?.finished && rfq.status !== 'Filled') ? rfq : null;
  // After the end: a creation that never took effect says why; a chosen quote that did not fill says so; a fill tracked
  // from the RFQ's structure (or not taken over) keeps its call for a person.
  const ended = live || rfq === null ? null
    : rfq.status === 'Filled' ? rfq.error
    : rfq.selectedQuoteId !== null ? `选中的报价没有成交（${view?.statusName ?? rfq.status}）`
    : rfq.status === 'Failed' && rfq.error ? `上一笔询价未生效：${rfq.error}` : null;
  const errors = [
    read.status === 'offline' ? '当前离线，组合询价与报价已暂停同步，请恢复网络后刷新。' : null,
    read.error ? `刷新失败：${read.error.message}` : null,
    view?.readError ?? null,
    live ? rfq?.error ?? null : ended,
  ].filter((text): text is string => text !== null);
  const current = selected ? view?.quotes.find(quote => quote.quoteId === selected.quote.quoteId) ?? null : null;
  const dialogBlocked = !selected || sending || executionPending ? null : readIssue ?? (!rfqOpen(rfq) ? '询价已不在可执行状态，请关闭' : current?.problem ?? null);
  return <div className="tab-pane">
    <section className="panel rfq-panel" aria-label="组合询价">
      <div className="panel-h"><h2>组合询价<span className="heading-detail">RFQ</span></h2><span className="source-tag">{status}</span></div>
      <div className="panel-b">
        {notice ? <p className={`orders-notice${notice.tone === 'error' ? ' loss' : ''}`} role="status">{notice.text}</p> : null}
        <div className="rfq-controls">
          <p>{live && rfq ? `${rfqStrategyLabel(rfq.mode)} · 每腿 ${quantityText(rfq.legs[0]?.qty ?? '0')} BTC · 发给 ${rfq.counterparties.length} 家做市商` : strategy === 'manual_custom' || strategy === 'trend_m50' ? `当前执行台选择：${rfqStrategyLabel(strategy)}` : `按执行台当前选择询价：${rfqStrategyLabel(strategy)} · 每腿 ${quantity ?? '--'} BTC`}
            <span>{createProblem && !live ? createProblem : '整组一次成交；执行前服务按报价价格再核风险上限与到期日，成交后按开仓组合跟踪。'}</span></p>
          <button className="button ghost" type="button" disabled={createProblem !== null} title={createProblem ?? undefined} onClick={() => void create()}>{creating ? '创建中…' : '创建 RFQ ↗'}</button>
          <button className="button close-button" type="button" disabled={cancelProblem !== null} title={cancelProblem ?? undefined} onClick={() => void cancel()}>{canceling ? '取消中…' : '取消询价'}</button>
        </div>
        {[...new Set(errors)].map(text => <p key={text} className="loss" role="status">{text}</p>)}
        {live && shown?.rfqId && shown.selectedQuoteId ? <EvidenceReview key={shown.linkId} kind="rfq" id={shown.rfqId} link={shown.linkId} /> : null}
        <div className="rfq-meta">
          <span>询价 ID <b>{shown?.rfqId ?? '--'}</b></span><span>类型 <b>{shown ? rfqStrategyLabel(shown.mode) : '--'}</b></span>
          <span>有效期 <b>{shown?.expiresAt ? `${utcTime(shown.expiresAt).slice(6)} UTC` : '--'}</b></span><span>报价数 <b>{live ? view?.quotes.length ?? 0 : 0}</b></span>
          {shown?.selectedDesk ? <span>已选做市商 <b>{shown.selectedDesk}</b></span> : null}
        </div>
        {live && view?.quotes.length ? <div className="rfq-quotes">{view.quotes.map(quote => <QuoteCard key={quote.quoteId} quote={quote} view={view} serverNowMs={serverNowMs} disabled={executeBlocked}
          onExecute={choice => { if (!rfq?.rfqId || sendingRef.current || executeBlockedRef.current) return; setChanged(false); setDialogError(null); setUnansweredQuote(null); setSelected({ rfqId: rfq.rfqId, quote: choice, fingerprint: quoteFingerprint(rfq.rfqId, choice) }); }} />)}</div>
          : <div className="rfq-quotes empty">{live ? rfq?.status === 'Active' ? '暂无报价' : view?.statusName ?? '--' : rfq?.status === 'Filled' ? '上一笔询价已成交，见“组合执行”与“持仓”' : '暂无活动 RFQ'}</div>}
      </div>
    </section>
    <ExecuteDialog selected={selected} view={view} serverNowMs={serverNowMs} changed={changed} blocked={dialogBlocked} pendingUnknown={executionPending} error={dialogError} sending={sending}
      onClose={() => {
        if (sendingRef.current || leavingRef.current) return;
        const currentSelected = selectedRef.current;
        if (currentSelected && executionPending) {
          leavingRef.current = true;
          void dialog.confirm(LEAVE_UNANSWERED_EXECUTE, { title: '离开确认', confirmLabel: '确定关闭', tone: 'danger' }).then(ok => {
            if (!ok || !dialog.isAlive() || sendingRef.current) return;
            setSelected(null);
            setDialogError(null);
            setNotice({ tone: 'error', text: '上一笔报价执行结果待核对，请先到上方「交易回执」按原编号查询，切勿重复选择其它报价。' });
          }).finally(() => { leavingRef.current = false; });
          return;
        }
        setSelected(null); setDialogError(null);
      }} onSubmit={choice => void execute(choice)} />
  </div>;
}
