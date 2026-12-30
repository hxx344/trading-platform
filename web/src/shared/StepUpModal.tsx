import './step-up-modal.css';
import { LoaderCircle, ShieldCheck, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { StepUpIssueReply } from '../../../src/security/types.ts';
import { api, ApiError } from '../api.ts';
import { Callout } from '../StateViews.tsx';
import {
  cancelStepUp,
  completeStepUp,
  failStepUp,
  parseStepUpLockSeconds,
  resolveInitialStepUpMethod,
  resolveStepUpExpiresAt,
  savePreferredStepUpMethod,
  type ActiveStepUpPrompt,
  type StepUpFactor,
} from './step-up-client.ts';
import { startCoarseClock } from '../use-live-resource.ts';
import { singleUse } from '../../../src/security/step-up-scope.ts';

interface StepUpModalProps {
  readonly prompt: ActiveStepUpPrompt;
}

export function StepUpModal({ prompt }: StepUpModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const submittingRef = useRef(false);
  const aliveRef = useRef(true);

  const canTotp = prompt.methods.includes('totp');
  const canPassword = prompt.methods.includes('password');
  const allowTradingMode = prompt.scope === 'trade';

  const [mode, setMode] = useState<StepUpFactor>(() => resolveInitialStepUpMethod(prompt.methods));
  const [credential, setCredential] = useState('');
  const [tradingMode, setTradingMode] = useState(() => allowTradingMode);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lockUntilMs, setLockUntilMs] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  // 按单飞会话 id 打开顶层模态 dialog（堆叠在 KillSwitchDialog 等既有弹窗之上），并发挂起合并时不闪烁重置。
  useEffect(() => {
    const node = dialogRef.current;
    if (!node) return;
    if (!node.open) node.showModal();
    setMode(resolveInitialStepUpMethod(prompt.methods));
    setTradingMode(prompt.scope === 'trade');
    setCredential('');
    setErrorMessage(null);
    setLockUntilMs(null);
    inputRef.current?.focus();
    return () => { if (node.open) node.close(); };
  }, [prompt.id]);

  // 并发更严格请求收窄允许方式时，自动切换到剩余允许的方式，不覆盖已保存的用户偏好。
  useEffect(() => {
    if (!prompt.methods.includes(mode)) {
      setMode(resolveInitialStepUpMethod(prompt.methods));
      setCredential('');
      inputRef.current?.focus();
    }
  }, [prompt.methods, mode]);

  // 仅在命中限流锁定倒计时时启动可见性感知粗时钟。
  useEffect(() => {
    if (lockUntilMs === null) return undefined;
    if (Date.now() >= lockUntilMs) {
      setLockUntilMs(null);
      return undefined;
    }
    setNowMs(Date.now());
    return startCoarseClock(1_000, tick => {
      setNowMs(tick);
      if (tick >= lockUntilMs) setLockUntilMs(null);
    });
  }, [lockUntilMs]);

  const lockRemainingSec = lockUntilMs === null ? 0 : Math.max(0, Math.ceil((lockUntilMs - nowMs) / 1000));
  const locked = lockRemainingSec > 0;
  const hasInput = mode === 'totp' ? credential.trim().length > 0 : credential.length > 0;

  function switchMode(next: StepUpFactor) {
    if (submittingRef.current || next === mode) return;
    setMode(next);
    if (canTotp && canPassword) savePreferredStepUpMethod(next);
    setCredential('');
    setErrorMessage(null);
    queueMicrotask(() => inputRef.current?.focus());
  }

  function handleCancel() {
    if (submittingRef.current) return;
    setCredential('');
    cancelStepUp(undefined, prompt.id);
  }

  async function handleSubmit() {
    if (submittingRef.current || locked || !hasInput) return;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMessage(null);

    const flightId = prompt.id;
    const body = mode === 'totp' ? { code: credential.trim() } : { password: credential };
    try {
      const issued = await api<StepUpIssueReply>('/api/security/step-up', {
        body: {
          ...body,
          scope: prompt.scope,
          ...(allowTradingMode && tradingMode ? { tradingMode: true } : {}),
        },
      });
      if (canTotp && canPassword) savePreferredStepUpMethod(mode);
      if (!aliveRef.current) return;
      setCredential('');
      completeStepUp(
        { token: issued.token, expiresAt: resolveStepUpExpiresAt(issued), method: issued.method },
        flightId,
      );
    } catch (error) {
      if (!aliveRef.current) return;
      if (error instanceof ApiError) {
        // Fail-closed：totp.json 异常不可恢复，立刻关闭弹窗并将错误交回原调用方展示，绝不循环弹窗。
        if (error.code === 'totp_file_invalid') {
          setCredential('');
          failStepUp(error, flightId);
          return;
        }
        // 真实会话失效已由 api.ts 触发 invalidateStepUpSession 清理并关闭弹窗。
        if (error.status === 401 && error.code !== 'step_up_failed') {
          setCredential('');
          return;
        }
        const lockSec = parseStepUpLockSeconds(error.message, error.status);
        if (lockSec > 0) {
          const until = Date.now() + lockSec * 1000;
          setLockUntilMs(until);
          setNowMs(Date.now());
        }
      }
      setErrorMessage(error instanceof Error ? error.message : '二次校验失败，请重试');
      setCredential('');
      queueMicrotask(() => inputRef.current?.focus());
    } finally {
      submittingRef.current = false;
      if (aliveRef.current) setSubmitting(false);
    }
  }

  return createPortal(
    <dialog
      ref={dialogRef}
      className="tp-dialog stepup-dialog"
      data-stepup-modal=""
      data-stepup-modal-category={prompt.category ?? ''}
      data-stepup-modal-mode={mode}
      aria-labelledby="stepup-dialog-title"
      aria-describedby="stepup-dialog-desc"
      onCancel={event => { event.preventDefault(); handleCancel(); }}
      onClick={event => { if (event.target === dialogRef.current) handleCancel(); }}
    >
      <div className="tp-dialog-card">
        <header className="tp-dialog-head">
          <div className="tp-dialog-title">
            <ShieldCheck size={19} aria-hidden="true" />
            <h2 id="stepup-dialog-title">高危操作二次校验</h2>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭二次校验弹窗"
            disabled={submitting}
            onClick={handleCancel}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <form
          className="stepup-form"
          onSubmit={event => { event.preventDefault(); void handleSubmit(); }}
        >
          <div className="tp-dialog-body stepup-dialog-body">
            <div className="stepup-context" id="stepup-dialog-desc">
              <div className="stepup-context-head">
                <span className="stepup-context-title">本次操作</span>
                {prompt.pendingCount > 1 ? (
                  <span className="stepup-pending-badge" data-stepup-pending-count={String(prompt.pendingCount)}>
                    待合并放行 {prompt.pendingCount} 个请求
                  </span>
                ) : null}
              </div>
              {prompt.labels.length > 0 ? (
                <ul className="stepup-tags" aria-label="本次受保护操作类别">
                  {prompt.labels.map(label => <li key={label}>{label}</li>)}
                </ul>
              ) : null}
              {!allowTradingMode || !prompt.labels.length ? <p className="stepup-context-msg">{prompt.message}</p> : null}
            </div>

            {canTotp && canPassword ? (
              <div className="stepup-mode-switch" role="group" aria-label="选择二次校验方式">
                <button
                  type="button"
                  className={mode === 'totp' ? 'stepup-mode-btn active' : 'stepup-mode-btn'}
                  aria-pressed={mode === 'totp'}
                  disabled={submitting}
                  data-stepup-mode-btn="totp"
                  onClick={() => switchMode('totp')}
                >
                  6 位 TOTP / 恢复码
                </button>
                <button
                  type="button"
                  className={mode === 'password' ? 'stepup-mode-btn active' : 'stepup-mode-btn'}
                  aria-pressed={mode === 'password'}
                  disabled={submitting}
                  data-stepup-mode-btn="password"
                  onClick={() => switchMode('password')}
                >
                  当前登录密码
                </button>
              </div>
            ) : null}

            <div className="stepup-field">
              <label htmlFor="stepup-modal-input">
                {mode === 'totp' ? '6 位 TOTP 动态验证码或一次性恢复码' : '当前登录密码'}
              </label>
              <input
                ref={inputRef}
                id="stepup-modal-input"
                data-stepup-modal-input=""
                type={mode === 'totp' ? 'text' : 'password'}
                inputMode={mode === 'totp' ? 'text' : undefined}
                autoComplete={mode === 'totp' ? 'one-time-code' : 'current-password'}
                spellCheck={false}
                placeholder={mode === 'totp' ? '例如：123456 或 XXXX-XXXX' : '输入当前页面登录密码'}
                value={credential}
                disabled={submitting}
                onChange={event => setCredential(event.target.value)}
              />
            </div>

            {errorMessage ? (
              <div data-stepup-modal-error="">
                <Callout tone="error">
                  <span>{errorMessage}</span>
                  {locked ? (
                    <span className="stepup-countdown" data-stepup-modal-countdown="">
                      {' '}（请等待 {lockRemainingSec} 秒后重试）
                    </span>
                  ) : null}
                </Callout>
              </div>
            ) : null}

            {allowTradingMode ? (
              <label className="stepup-trading">
                <input
                  type="checkbox"
                  data-trading-mode
                  checked={tradingMode}
                  disabled={submitting}
                  onChange={event => setTradingMode(event.target.checked)}
                />
                <span>
                  开启交易模式（24 小时）
                  <small>覆盖日常交易、调杠杆和改策略参数。刷新页面或服务重启后仍有效，无空闲自动锁，可在顶栏或设置中随时锁定。凭据、钱包、金库、配额、人工核清、2FA 变更和系统更新仍需另验。</small>
                </span>
              </label>
            ) : null}
            <p className="stepup-note">
              {singleUse(prompt.scope) ? '仅授权本次操作。'
                : prompt.scope === 'update' ? '本次验证仅用于系统更新，在同一浏览器和登录会话中有效 24 小时。刷新页面或重启服务后仍有效。'
                : prompt.scope === 'risk' ? '本页配额、熔断或杠杆核清的验证有效期为 30 分钟，刷新后需重新验证。'
                : allowTradingMode && tradingMode ? ''
                : allowTradingMode ? '未开启交易模式时，本页日常交易、调杠杆和改策略参数的有效期为 5 分钟，刷新后需重新验证。'
                : '本页同类操作的验证有效期为 5 分钟，刷新后需重新验证。'}
              {prompt.scope === 'update' ? '验证通过后将继续提交本次更新。' : '验证通过后将保留原请求编号并继续提交。'}
            </p>
          </div>

          <footer className="tp-dialog-foot stepup-foot">
            <button
              type="button"
              className="button secondary"
              data-stepup-modal-cancel=""
              disabled={submitting}
              onClick={handleCancel}
            >
              取消
            </button>
            <button
              type="submit"
              className="button primary"
              data-stepup-modal-submit=""
              disabled={submitting || locked || !hasInput}
              aria-busy={submitting ? 'true' : undefined}
            >
              {submitting ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : <ShieldCheck size={15} aria-hidden="true" />}
              {submitting ? '正在校验…' : locked ? `已限流（${lockRemainingSec}s）` : '验证并继续'}
            </button>
          </footer>
        </form>
      </div>
    </dialog>,
    document.body,
  );
}
