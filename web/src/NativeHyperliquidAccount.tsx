import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { utc } from './MonitorFundingHistory.tsx';
import {
  HL_ACCOUNT_STATUS_LABELS, NATIVE_HL_ACCOUNT_ENDPOINT, NATIVE_HL_ACCOUNT_REMOVE_ENDPOINT, buildHlAccountBody, hlExpiryNote, parseHlAccountView,
  type HlAccountView,
} from './native-hyperliquid.ts';

// 原生跨所的 Hyperliquid 账户卡片（docs/native-spread.md《Hyperliquid 场所》），版式沿用 Variational 会话表单。私钥只留在
// 密码框里：不进 React 状态、浏览器存储或网址，保存、移除、收起和离开页面时清空。
type Props = { id: string; now: number; onClose: () => void; onSaved: () => void; onExpired: () => void };
type Busy = 'loading' | 'saving' | 'removing' | null;

export function HyperliquidAccountForm({ id, now, onClose, onSaved, onExpired }: Props) {
  const [view, setView] = useState<HlAccountView | null>(null);
  const [busy, setBusy] = useState<Busy>('loading');
  const [filled, setFilled] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [needsReload, setNeedsReload] = useState(false);
  const addressInput = useRef<HTMLInputElement | null>(null);
  const keyInput = useRef<HTMLInputElement | null>(null);
  const masterInput = useRef<HTMLInputElement | null>(null);
  const pending = useRef<AbortController | null>(null);
  const callbacks = useRef({ onSaved, onExpired });
  callbacks.current = { onSaved, onExpired };
  const dialog = useDialogGuard();

  const clearFields = useCallback(() => {
    for (const field of [addressInput.current, keyInput.current, masterInput.current]) if (field) field.value = '';
    setFilled(false);
  }, []);

  const run = useCallback(async (kind: Exclude<Busy, null>, body?: unknown) => {
    const controller = new AbortController(); pending.current = controller;
    setBusy(kind); setError(''); setSuccess('');
    try {
      const raw = await api<unknown>(kind === 'removing' ? NATIVE_HL_ACCOUNT_REMOVE_ENDPOINT : NATIVE_HL_ACCOUNT_ENDPOINT, {
        signal: controller.signal, timeoutMs: kind === 'loading' ? 12_000 : 30_000, ...(body === undefined ? {} : { body }),
      });
      if (controller.signal.aborted) return;
      const data = parseHlAccountView(raw);
      if (kind === 'saving') {
        if (!data.configured) throw new Error('保存结果未确认');
        setSuccess('已保存 Hyperliquid 账户，API 钱包授权已核实。');
        clearFields();
        callbacks.current.onSaved();
      } else if (kind === 'removing') {
        setSuccess('已移除 Hyperliquid 账户。');
        clearFields();
        callbacks.current.onSaved();
      }
      setView(data); setNeedsReload(false);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof ApiError && reason.status === 401) { callbacks.current.onExpired(); return; }
      if (kind === 'loading') { setError('账户状态读取失败，请刷新后重试。'); setNeedsReload(true); return; }
      // 服务端带错误码的拒绝说明没有改动；没有错误码的应答（超时、网关）结果未知，先刷新再说。
      if (reason instanceof ApiError && reason.code) setError(reason.message || '操作失败，请稍后重试。');
      else { setError('操作结果未确认，请刷新状态后再重试。'); setNeedsReload(true); }
    } finally {
      if (!controller.signal.aborted && pending.current === controller) { pending.current = null; setBusy(null); }
    }
  }, [clearFields]);

  useEffect(() => {
    void run('loading');
    window.addEventListener('pagehide', clearFields);
    return () => {
      pending.current?.abort(); pending.current = null;
      clearFields();
      window.removeEventListener('pagehide', clearFields);
    };
  }, [run, clearFields]);

  const reload = () => { if (!pending.current && !document.hidden) void run('loading'); };
  const save = () => {
    if (pending.current || document.hidden || !view?.available || needsReload) return;
    const input = buildHlAccountBody(addressInput.current?.value ?? '', keyInput.current?.value ?? '', masterInput.current?.value ?? '');
    if (!input.ok) {
      setError(input.message);
      (input.field === 'address' ? addressInput : input.field === 'privateKey' ? keyInput : masterInput).current?.focus();
      return;
    }
    void run('saving', input.body);
  };
  const remove = async () => {
    if (pending.current || document.hidden || !view?.configured || needsReload) return;
    if (!await dialog.confirm('移除后立即删除服务器上的 API 钱包私钥并停用 Hyperliquid 场所；账户有未结束任务时会被拒绝，须先完成核对。确认移除？', {
      title: '移除 Hyperliquid 账户', confirmLabel: '确认移除', tone: 'danger',
    })) return;
    if (!dialog.isAlive() || pending.current || document.hidden) return;
    void run('removing', {});
  };

  const expiry = view ? hlExpiryNote(view, now) : null;
  const disabled = busy !== null || !view?.available;
  const changed = () => {
    setFilled(Boolean(addressInput.current?.value.trim() && keyInput.current?.value.trim()));
    setSuccess('');
  };
  return <section id={id} className="variational-session" aria-labelledby={`${id}-heading`}>
    <div className="variational-session-heading">
      <div>
        <h3 id={`${id}-heading`}>配置或移除 Hyperliquid 账户</h3>
        <p id={`${id}-help`}>在 Hyperliquid「More → API」为交易账户授权一个专用 API 钱包，把交易账户地址和该 API 钱包的私钥填在这里。API 钱包只能下单与撤单，不能提币；私钥只存在服务器数据目录的 0600 文件里，仅执行进程读取。保存时会向 Hyperliquid 核实授权。</p>
      </div>
      <button type="button" className="variational-session-close" onClick={onClose} aria-label="收起 Hyperliquid 账户表单">收起</button>
    </div>
    <div className="variational-session-status" aria-live="polite">
      {view ? <>
        <p>{view.available ? HL_ACCOUNT_STATUS_LABELS[view.status] : '当前环境无法配置账户'}</p>
        {view.addressMasked ? <p>交易账户：<span className="mono">{view.addressMasked}</span>{view.masterMasked ? <>（子账户，所属主账户 <span className="mono">{view.masterMasked}</span>）</> : null}</p> : null}
        {view.agentMasked ? <p>API 钱包：<span className="mono">{view.agentMasked}</span></p> : null}
        {view.configured ? <p>{view.validUntil ? `授权到期时间：${utc(view.validUntil)}` : '授权到期时间未知'}{view.updatedAt ? `；最近保存：${utc(view.updatedAt)}` : ''}</p> : null}
        {expiry ? <p className="variational-session-warning">{expiry}</p> : null}
        {view.error ? <p className="variational-session-warning">{view.error}</p> : null}
      </> : <p>{busy === 'loading' ? '正在读取账户状态…' : '尚未读取账户状态'}</p>}
    </div>
    <form className="variational-session-form variational-session-stack" onSubmit={event => { event.preventDefault(); save(); }}>
      <div className="variational-session-field">
        <label htmlFor={`${id}-address`}>交易账户地址</label>
        <input ref={addressInput} id={`${id}-address`} name="hyperliquid-account-address" type="text" inputMode="text" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={42} placeholder="0x…（主账户地址；用子账户交易时填子账户地址）" required aria-describedby={`${id}-help`} disabled={disabled} onChange={changed} />
      </div>
      <div className="variational-session-field">
        <label htmlFor={`${id}-key`}>API 钱包私钥</label>
        <input ref={keyInput} id={`${id}-key`} name="hyperliquid-agent-key" type="password" autoComplete="new-password" autoCapitalize="none" spellCheck={false} maxLength={66} placeholder="64 位十六进制；不要填主账户私钥" required aria-describedby={`${id}-help`} disabled={disabled} onChange={changed} />
      </div>
      <div className="variational-session-field">
        <label htmlFor={`${id}-master`}>所属主账户地址（仅子账户填写）</label>
        <input ref={masterInput} id={`${id}-master`} name="hyperliquid-master-address" type="text" inputMode="text" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={42} placeholder="主账户自己下单时留空" aria-describedby={`${id}-help`} disabled={disabled} onChange={changed} />
      </div>
      <div className="variational-session-actions">
        <button type="submit" disabled={disabled || !filled || needsReload}>{busy === 'saving' ? '核实并保存中…' : '核实并保存'}</button>
        <button type="button" className="variational-session-reload" disabled={busy !== null} onClick={reload}>{busy === 'loading' ? '读取中…' : '刷新状态'}</button>
        {view?.configured ? <button type="button" className="button danger variational-session-remove" disabled={busy !== null || needsReload} onClick={() => void remove()}>{busy === 'removing' ? '移除中…' : '移除账户'}</button> : null}
      </div>
    </form>
    {error ? <p className="variational-session-warning" role="alert">{error}</p> : null}
    {success ? <p className="variational-session-success" role="status">{success}</p> : null}
  </section>;
}
