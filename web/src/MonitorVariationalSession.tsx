import { useEffect, useRef, useState } from 'react';
import { ApiError, api } from './api.ts';
import { utc } from './MonitorFundingHistory.tsx';
import {
  AUTO_REFRESH_LABELS, SESSION_STATUS_LABELS, VARIATIONAL_SESSION_ENDPOINT, VARIATIONAL_SESSION_REFRESH_ENDPOINT,
  buildSessionSaveBody, parseRefreshReply, parseSessionView, saveFailure, shownStatus, type SessionView,
} from './monitor-variational.ts';

// The Var token form under the Variational row (M-3d-1 + M-3d-3), laid out as the workbench's modules/monitor/app/variational-session.tsx
// (8470785). Changed: times are UTC like the rest of this page; reads, saves and manual refreshes go through api() (POST with
// the page request header); a 401 hands over to the login page. Both vr-token and optional vr-ll-token stay in password fields only:
// never in React state, browser storage or the URL, and both fields are cleared after a save and when the form closes.
type Props = { id: string; now: number; onClose: () => void; onSaved: () => void; onExpired: () => void };

export function VariationalSessionForm({ id, now, onClose, onSaved, onExpired }: Props) {
  const [view, setView] = useState<SessionView | null>(null);
  const [busy, setBusy] = useState<'loading' | 'saving' | 'refreshing' | null>('loading');
  const [hasToken, setHasToken] = useState(false);
  const [error, setError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const [needsReload, setNeedsReload] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  const llInput = useRef<HTMLInputElement | null>(null);
  const pending = useRef<AbortController | null>(null);

  async function run(kind: 'loading' | 'saving' | 'refreshing', body?: unknown) {
    const controller = new AbortController(); pending.current = controller;
    setBusy(kind); setError(''); setSuccessMessage('');
    const endpoint = kind === 'refreshing' ? VARIATIONAL_SESSION_REFRESH_ENDPOINT : VARIATIONAL_SESSION_ENDPOINT;
    try {
      const raw = await api<unknown>(endpoint, { signal: controller.signal, timeoutMs: kind === 'loading' ? 12_000 : 20_000, ...(body === undefined ? {} : { body }) });
      if (controller.signal.aborted) return;
      if (kind === 'refreshing') {
        const { view: nextView, rotated } = parseRefreshReply(raw);
        setView(nextView); setNeedsReload(false);
        setSuccessMessage(rotated
          ? '已续期 Var token，后台会在下一轮采集时自动使用，通常在 15 秒内更新，无需重启。'
          : '续期接口正常，当前 token 尚未进入换发窗口，到期前后台将自动续期。');
        if (rotated) onSaved();
        return;
      }
      const data = parseSessionView(raw);
      if (kind === 'saving') {
        if (!data.available || !data.configured) throw new Error('保存结果未确认');
        setSuccessMessage(data.autoRefresh.configured
          ? '已保存并启用自动续期，后台会在下一轮采集时自动使用，通常在 15 秒内更新，无需重启。'
          : '已保存，后台会在下一轮采集时自动使用，通常在 15 秒内更新，无需重启。');
        setHasToken(false);
        if (input.current) input.current.value = '';
        if (llInput.current) llInput.current.value = '';
        onSaved();
      }
      setView(data); setNeedsReload(false);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof ApiError && reason.status === 401) { onExpired(); return; }
      if (kind === 'loading') { setError('配置读取失败，请刷新配置后重试。'); setNeedsReload(true); return; }
      const failure = saveFailure(reason);
      setError(failure.message);
      if (failure.reload) setNeedsReload(true);
    } finally {
      if (!controller.signal.aborted && pending.current === controller) { pending.current = null; setBusy(null); }
    }
  }

  useEffect(() => {
    const field = input.current, llField = llInput.current;
    void run('loading');
    const hide = () => { if (document.hidden) onClose(); };
    document.addEventListener('visibilitychange', hide);
    return () => {
      pending.current?.abort(); pending.current = null;
      if (field) field.value = '';
      if (llField) llField.value = '';
      document.removeEventListener('visibilitychange', hide);
    };
    // Read once when the form opens; run() only sets this form's state.
  }, [onClose]);

  const reload = () => { if (!pending.current && !document.hidden) void run('loading'); };
  const save = () => {
    if (pending.current || document.hidden || !view?.available || needsReload) return;
    const token = input.current?.value.trim() ?? '';
    if (!token) { setError('请填写 Cookie 中 vr-token 的值。'); input.current?.focus(); return; }
    const llToken = llInput.current?.value.trim() ?? '';
    void run('saving', buildSessionSaveBody(token, llToken, view.revision));
  };
  const refreshNow = () => {
    if (pending.current || document.hidden || !view?.available || !view.autoRefresh.configured || needsReload) return;
    void run('refreshing', { revision: view.revision });
  };

  const status = view ? shownStatus(view, now) : null;
  return <section id={id} className="variational-session" aria-labelledby={`${id}-heading`}>
    <div className="variational-session-heading"><div><h3 id={`${id}-heading`}>更新 Var token</h3><p id={`${id}-help`}>公开价格和资金费无需 token。需要认证报价时，从已登录 Variational 的浏览器 Cookie 分别复制 vr-token 与（可选）vr-ll-token 的值，均不要粘贴整段 Cookie；填了 vr-ll-token 后后台会在到期前自动续期，留空则关闭自动续期。</p></div><button type="button" className="variational-session-close" onClick={onClose} aria-label="收起 Var token 表单">收起</button></div>
    <div className="variational-session-status" aria-live="polite">
      {view && status ? <>
        <p>{view.available ? SESSION_STATUS_LABELS[status] : '当前环境无法更新会话'}</p>
        {view.configured ? <p>{view.expiresAt ? `token 声明到期时间：${utc(view.expiresAt)}` : '到期时间未知'}{view.updatedAt ? `；最近保存：${utc(view.updatedAt)}` : ''}</p> : null}
        {view.configured || view.autoRefresh.configured ? <p>自动续期：{AUTO_REFRESH_LABELS[view.autoRefresh.status]}{view.autoRefresh.lastRefreshedAt ? `；最近续期：${utc(view.autoRefresh.lastRefreshedAt)}` : ''}{view.autoRefresh.expiresAt ? `；vr-ll-token 到期：${utc(view.autoRefresh.expiresAt)}` : ''}</p> : null}
        {view.error ? <p className="variational-session-warning">{view.error}</p> : null}
        {view.autoRefresh.error ? <p className="variational-session-warning">{view.autoRefresh.error}</p> : null}
      </> : <p>{busy === 'loading' ? '正在读取配置…' : '尚未读取配置'}</p>}
    </div>
    <form className="variational-session-form variational-session-stack" onSubmit={event => { event.preventDefault(); save(); }}>
      <div className="variational-session-field">
        <label htmlFor={`${id}-token`}>新的 vr-token</label>
        <input ref={input} id={`${id}-token`} name="variational-session-token" type="password" autoComplete="new-password" autoCapitalize="none" spellCheck={false} maxLength={8192} required aria-describedby={`${id}-help`} disabled={busy !== null || !view?.available} onChange={event => { setHasToken(Boolean(event.currentTarget.value.trim())); setSuccessMessage(''); }} />
      </div>
      <div className="variational-session-field">
        <label htmlFor={`${id}-ll-token`}>自动续期 vr-ll-token（可选，约 7 天有效）</label>
        <input ref={llInput} id={`${id}-ll-token`} name="variational-ll-token" type="password" autoComplete="new-password" autoCapitalize="none" spellCheck={false} maxLength={4096} placeholder="留空表示不启用或关闭自动续期" aria-describedby={`${id}-help`} disabled={busy !== null || !view?.available} onChange={() => { setSuccessMessage(''); }} />
      </div>
      <div className="variational-session-actions">
        <button type="submit" disabled={busy !== null || !view?.available || !hasToken || needsReload}>{busy === 'saving' ? '保存中…' : '保存 token'}</button>
        {view?.autoRefresh.configured ? <button type="button" className="variational-session-reload" disabled={busy !== null || !view?.available || needsReload} onClick={refreshNow}>{busy === 'refreshing' ? '续期中…' : '立即续期'}</button> : null}
        <button type="button" className="variational-session-reload" disabled={busy !== null} onClick={reload}>{busy === 'loading' ? '读取中…' : '刷新配置'}</button>
      </div>
    </form>
    {error ? <p className="variational-session-warning" role="alert">{error}</p> : null}
    {successMessage ? <p className="variational-session-success" role="status">{successMessage}</p> : null}
  </section>;
}
