import { LoaderCircle, OctagonAlert, RefreshCw, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, ApiError } from '../api.ts';
import { stamp } from '../labels.ts';
import { RequestIds } from '../shared/request-ids.ts';
import { StepUpCancelledError, StepUpUnavailableError } from '../shared/step-up-client.ts';
import { Callout } from '../StateViews.tsx';
import {
  buildKillSwitchBody,
  isConfirmPhraseReady,
  KILL_EVENT_STATUS_LABELS,
  KILL_MODULE_STATUS_LABELS,
  KILL_SWITCH_PATH,
  KILL_SWITCH_PHRASE,
  KILL_SWITCH_TIMEOUT_MS,
  MAX_KILL_SWITCH_REASON,
  unresolvedKillSwitchModules,
  type KillSwitchEvent,
} from './overview-model.ts';
import './kill-switch-dialog.css';

interface KillSwitchDialogProps {
  open: boolean;
  onClose: () => void;
  onCompleted?: (event: KillSwitchEvent) => void;
  onExpired?: () => void;
}

export function KillSwitchDialog({ open, onClose, onCompleted, onExpired }: KillSwitchDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const requestIdsRef = useRef<RequestIds>(new RequestIds());
  const submittingRef = useRef(false);

  const [confirmInput, setConfirmInput] = useState('');
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [unknownRetryHint, setUnknownRetryHint] = useState(false);
  const [result, setResult] = useState<KillSwitchEvent | null>(null);
  const [retryRound, setRetryRound] = useState(0);

  useEffect(() => {
    const node = dialogRef.current;
    if (!open || !node) return;
    if (!node.open) node.showModal();
    inputRef.current?.focus();
    return () => { if (node.open) node.close(); };
  }, [open]);

  if (!open) return null;

  const confirmReady = isConfirmPhraseReady(confirmInput);
  const unresolved = unresolvedKillSwitchModules(result);

  async function submit(modules?: readonly string[]) {
    if (submittingRef.current || !isConfirmPhraseReady(confirmInput)) return;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMessage(null);
    setUnknownRetryHint(false);

    const key = modules && modules.length > 0 ? `ks-retry-${retryRound}` : `ks-all-${retryRound}`;
    const fingerprint = JSON.stringify({
      reason: reason.trim(),
      modules: modules && modules.length > 0 ? [...modules].sort() : null,
    });

    try {
      // L204 / L229：网络断连、超时及 502/503/504 视为结果未知，保留原 requestId 供重试幂等续查。
      const settles = (error: unknown): boolean => (
        error instanceof ApiError
        && typeof error.status === 'number'
        && error.status !== 502
        && error.status !== 503
        && error.status !== 504
      );
      const event = await requestIdsRef.current.run(
        key,
        fingerprint,
        requestId => api<KillSwitchEvent>(KILL_SWITCH_PATH, {
          body: buildKillSwitchBody({
            confirmPhrase: confirmInput,
            requestId,
            reason,
            modules,
          }),
          timeoutMs: KILL_SWITCH_TIMEOUT_MS,
        }),
        settles,
      );
      setResult(event);
      setRetryRound(prev => prev + 1);
      onCompleted?.(event);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onExpired?.();
      }
      const isSettledHttp = error instanceof StepUpCancelledError
        || error instanceof StepUpUnavailableError
        || (error instanceof ApiError
          && typeof error.status === 'number'
          && error.status !== 502
          && error.status !== 503
          && error.status !== 504);
      if (!isSettledHttp) {
        setUnknownRetryHint(true);
      }
      setErrorMessage(error instanceof Error ? error.message : '急停请求失败，请重试并核对各模块状态');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  function handleClose() {
    if (submittingRef.current) return;
    onClose();
  }

  return createPortal(
    <dialog
      ref={dialogRef}
      className="tp-dialog tp-dialog-danger ks-dialog"
      data-kill-switch-dialog=""
      aria-labelledby="ks-dialog-title"
      aria-describedby="ks-dialog-desc"
      onCancel={event => { event.preventDefault(); handleClose(); }}
      onClick={event => { if (event.target === dialogRef.current) handleClose(); }}
    >
      <div className="tp-dialog-card">
        <header className="tp-dialog-head">
          <div className="tp-dialog-title">
            <OctagonAlert size={19} aria-hidden="true" />
            <h2 id="ks-dialog-title">一键全局急停（Kill Switch）</h2>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭全局急停弹窗"
            disabled={submitting}
            onClick={handleClose}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <div className="tp-dialog-body ks-dialog-body">
          <div className="ks-warning-box" id="ks-dialog-desc">
            <strong>高危资金控制操作：将并发向全平台全部已启用策略下发急停指令</strong>
            <ul>
              <li>立即暂停原油/海力士/原生跨所自动规则、除息套利和 Bitget 四腿续批、期权自动开仓、Apyx 循环贷、MEV 与 DEX 价差策略。</li>
              <li>立即撤销双腿在途任务、Apyx CoW 买单、CrossEx RPI 挂单与期权活动任务/RFQ。</li>
              <li>不会自动市价强平既有对冲持仓；如任一模块失败或超时将如实标红，绝不谎报全部停止，并立即发送 P0 告警。</li>
            </ul>
          </div>

          <div className="ks-field">
            <label htmlFor="ks-reason">急停原因（可选，写入审计库与 P0 告警）</label>
            <input
              id="ks-reason"
              type="text"
              maxLength={MAX_KILL_SWITCH_REASON}
              value={reason}
              disabled={submitting}
              placeholder="例如：盘口剧烈异动 / 交易所接口故障"
              onChange={e => setReason(e.target.value)}
            />
          </div>

          <div className="ks-field">
            <label htmlFor="ks-confirm-input">
              请输入确认短语 <span className="ks-phrase-hint">{KILL_SWITCH_PHRASE}</span> 以激活提交
            </label>
            <input
              ref={inputRef}
              id="ks-confirm-input"
              data-ks-confirm-input=""
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={confirmInput}
              disabled={submitting}
              placeholder={KILL_SWITCH_PHRASE}
              onChange={e => setConfirmInput(e.target.value)}
            />
          </div>

          {errorMessage ? (
            <Callout tone="error">
              <strong>急停请求异常：</strong>{errorMessage}
              {unknownRetryHint ? '（已保留原请求编号，点击重试将幂等续查/去重，不会重复执行）' : ''}
            </Callout>
          ) : null}

          <HistoricalHandoffs />

          {result ? (
            <div
              className={`ks-result-box ${result.allConfirmedStopped ? 'confirmed' : 'unresolved'}`}
              data-ks-result=""
            >
              {result.allConfirmedStopped ? (
                <Callout tone="success">
                  全部目标模块已确认停止或处于空闲（暂停 {result.summary.paused} / 撤单 {result.summary.cancelled} / 空闲 {result.summary.idle}）。
                </Callout>
              ) : (
                <Callout tone="error">
                  <strong>存在未确认停止的模块！</strong>
                  失败 {result.summary.failed}、未知 {result.summary.unknown}（暂停 {result.summary.paused} / 撤单 {result.summary.cancelled} / 空闲 {result.summary.idle}）。请勿假设已全部停机，立即核对下方标红模块并重试。
                </Callout>
              )}

              <div className="ks-result-head">
                <span>执行状态：{KILL_EVENT_STATUS_LABELS[result.status]}</span>
                <span className="muted">
                  完成于 {stamp(result.finishedAt)} · {result.alertSent ? 'P0 告警已发出' : '告警未配置/待查'}
                  {!result.persisted ? ' · 审计库未落盘' : ''}
                </span>
              </div>

              <div className="ks-result-list">
                {result.modules.map(mod => (
                  <div
                    key={mod.module}
                    className={`ks-result-row ${mod.status}`}
                    data-ks-module-row={mod.module}
                    data-ks-module-status={mod.status}
                  >
                    <span className="ks-result-mod">{mod.label}</span>
                    <span className={`ks-result-badge ${mod.status}`}>
                      {KILL_MODULE_STATUS_LABELS[mod.status]}
                    </span>
                    <div className="ks-result-detail">
                      <span>{mod.message}</span>
                      <span className="muted"> ({mod.durationMs}ms)</span>
                      {mod.error ? <span className="ks-result-err">详情：{mod.error}</span> : null}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>

        <footer className="tp-dialog-foot ks-foot">
          <button
            type="button"
            className="button secondary"
            disabled={submitting}
            onClick={handleClose}
          >
            {result ? '关闭' : '取消'}
          </button>

          <div className="ks-foot-actions">
            {unresolved.length > 0 ? (
              <button
                type="button"
                className="button danger"
                data-ks-retry-failed=""
                disabled={!confirmReady || submitting}
                aria-busy={submitting ? 'true' : undefined}
                onClick={() => void submit(unresolved)}
              >
                {submitting ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <RefreshCw size={15} aria-hidden="true" />}
                重试失败/未知模块（{unresolved.length}）
              </button>
            ) : null}

            <button
              type="button"
              className="button danger"
              data-ks-submit=""
              disabled={!confirmReady || submitting}
              aria-busy={submitting ? 'true' : undefined}
              onClick={() => void submit()}
            >
              {submitting ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <OctagonAlert size={15} aria-hidden="true" />}
              {submitting ? '正在执行全平台急停…' : result ? '再次执行全部急停' : '确认执行全局急停'}
            </button>
          </div>
        </footer>
      </div>
    </dialog>,
    document.body,
  );
}

type Handoffs = ReturnType<import('../../../src/executor.ts').Executor['handoffs']>;

function HistoricalHandoffs() {
  const [page, setPage] = useState<Handoffs>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(new RequestIds());
  const inFlight = useRef(false);
  async function load(after = 0, item?: Handoffs['items'][number]) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNotice('');
    try {
      if (item?.review) {
        const reply = await pending.current.run(item.clientOrderId, item.review, requestId =>
          api<{ message: string }>('/api/jobs/review-handoff', {
            body: { jobId: item.jobId, requestId, review: item.review },
          }), () => false);
        setNotice(reply.message);
      }
      setPage(await api<Handoffs>('/api/jobs/handoffs?after=' + after));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '复核未完成，请刷新历史待核');
    } finally { setBusy(false); inFlight.current = false; }
  }
  return <div className="ks-handoffs">
    <button type="button" className="button secondary" disabled={busy} onClick={() => void load()}>
      {page ? '刷新历史待核' : '查看双腿历史待核'}
    </button>
    {notice && <p role="status">{notice}</p>}
    {page && <p className="muted">{page.items.length ? '仅查询原单，不发单、不撤单。复核后请重新确认急停结果。' : '暂无人工接管后未结的委托。急停结果以本轮核验为准。'}</p>}
    {page?.items.map(item => <div key={item.jobId + item.clientOrderId} className="ks-result-box unresolved">
      <strong>{item.venue} · {item.symbol} · 已成交 {item.filled}</strong>
      <div>{stamp(item.at)} · 客户号 {item.clientOrderId}{item.remoteId && ' · 原号 ' + item.remoteId}</div>
      <p>{item.message}</p>
      {item.lastReview && <p className="muted">上次复核 {stamp(item.lastReview.at)} · 共 {item.lastReview.count} 次</p>}
      {item.review && <button type="button" className="button secondary" disabled={busy}
        onClick={() => void load(0, item)}>只读复核原单</button>}
    </div>)}
    {page?.next != null && <button type="button" className="button secondary" disabled={busy}
      onClick={() => void load(page.next!)}>下一页待核</button>}
  </div>;
}
