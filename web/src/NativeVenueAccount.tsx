import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, api } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { utc } from './MonitorFundingHistory.tsx';
import { VENUE_ACCOUNT_SPECS, VENUE_ACCOUNT_STATUS_LABELS, parseVenueAccountView, type NativeAccountVenue, type VenueAccountView } from './native-venue-account.ts';

// 原生跨所账户配置卡片（Aster / Bitget 与 Hyperliquid 共用）：输入值只留在 DOM 输入框里，不进 React 状态、浏览器存储或网址，
// 保存、移除、收起和离开页面时清空。
type Busy = 'loading' | 'saving' | 'removing' | null;

export interface NativeAccountField {
  key: string;
  idSuffix?: string;
  name: string;
  label: string;
  secret: boolean;
  inputMode?: 'text' | 'numeric';
  maxLength: number;
  placeholder: string;
  required?: boolean;
}

export interface NativeAccountCardProps<V extends { available: boolean; configured: boolean; error: string }> {
  id: string;
  name: string;
  help: string;
  endpoint: string;
  removeEndpoint: string;
  savedMessage: string;
  removeConfirm: string;
  fields: readonly NativeAccountField[];
  parseView: (raw: unknown) => V;
  buildBody: (values: Readonly<Record<string, string>>) => { ok: true; body: unknown } | { ok: false; field: string; message: string };
  renderStatus: (view: V) => ReactNode;
  onClose: () => void;
  onSaved: () => void;
  onExpired: () => void;
}

export function NativeAccountCard<V extends { available: boolean; configured: boolean; error: string }>({
  id, name, help, endpoint, removeEndpoint, savedMessage, removeConfirm, fields,
  parseView, buildBody, renderStatus, onClose, onSaved, onExpired,
}: NativeAccountCardProps<V>) {
  const [view, setView] = useState<V | null>(null);
  const [busy, setBusy] = useState<Busy>('loading');
  const [filled, setFilled] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [needsReload, setNeedsReload] = useState(false);
  const inputs = useRef(new Map<string, HTMLInputElement>());
  const pending = useRef<AbortController | null>(null);
  const latest = useRef({ onSaved, onExpired, parseView, buildBody, savedMessage, name });
  latest.current = { onSaved, onExpired, parseView, buildBody, savedMessage, name };
  const dialog = useDialogGuard();

  const clearFields = useCallback(() => {
    for (const field of inputs.current.values()) field.value = '';
    setFilled(false);
  }, []);

  const run = useCallback(async (kind: Exclude<Busy, null>, body?: unknown) => {
    const controller = new AbortController(); pending.current = controller;
    setBusy(kind); setError(''); setSuccess('');
    try {
      const raw = await api<unknown>(kind === 'removing' ? removeEndpoint : endpoint, {
        signal: controller.signal, timeoutMs: kind === 'loading' ? 12_000 : 30_000, ...(body === undefined ? {} : { body }),
      });
      if (controller.signal.aborted) return;
      const data = latest.current.parseView(raw);
      if (kind === 'saving') {
        if (!data.configured) throw new Error('保存结果未确认');
        setSuccess(latest.current.savedMessage);
        clearFields();
        latest.current.onSaved();
      } else if (kind === 'removing') {
        setSuccess(`已移除 ${latest.current.name} 账户。`);
        clearFields();
        latest.current.onSaved();
      }
      setView(data); setNeedsReload(false);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof ApiError && reason.status === 401) { latest.current.onExpired(); return; }
      if (kind === 'loading') { setError('账户状态读取失败，请刷新后重试。'); setNeedsReload(true); return; }
      // 服务端带错误码的拒绝说明没有改动；没有错误码的应答（超时、网关）结果未知，先刷新再说。
      if (reason instanceof ApiError && reason.code) setError(reason.message || '操作失败，请稍后重试。');
      else { setError('操作结果未确认，请刷新状态后再重试。'); setNeedsReload(true); }
    } finally {
      if (!controller.signal.aborted && pending.current === controller) { pending.current = null; setBusy(null); }
    }
  }, [clearFields, endpoint, removeEndpoint]);

  useEffect(() => {
    void run('loading');
    window.addEventListener('pagehide', clearFields);
    return () => {
      pending.current?.abort(); pending.current = null;
      clearFields();
      window.removeEventListener('pagehide', clearFields);
    };
  }, [run, clearFields]);

  const values = (): Record<string, string> => Object.fromEntries(fields.map(field => [field.key, inputs.current.get(field.key)?.value ?? '']));
  const reload = () => { if (!pending.current && !document.hidden) void run('loading'); };
  const save = () => {
    if (pending.current || document.hidden || !view?.available || needsReload) return;
    const input = latest.current.buildBody(values());
    if (!input.ok) {
      setError(input.message);
      inputs.current.get(input.field)?.focus();
      return;
    }
    void run('saving', input.body);
  };
  const remove = async () => {
    if (pending.current || document.hidden || !view?.configured || needsReload) return;
    if (!await dialog.confirm(removeConfirm, { title: `移除 ${name} 账户`, confirmLabel: '确认移除', tone: 'danger' })) return;
    if (!dialog.isAlive() || pending.current || document.hidden) return;
    void run('removing', {});
  };

  const disabled = busy !== null || !view?.available;
  const changed = () => {
    const current = values();
    setFilled(fields.every(field => field.required === false || Boolean(current[field.key]!.trim())));
    setSuccess('');
  };
  return <section id={id} className="variational-session" aria-labelledby={`${id}-heading`}>
    <div className="variational-session-heading">
      <div>
        <h3 id={`${id}-heading`}>配置或移除 {name} 账户</h3>
        <p id={`${id}-help`}>{help}</p>
      </div>
      <button type="button" className="variational-session-close" onClick={onClose} aria-label={`收起 ${name} 账户表单`}>收起</button>
    </div>
    <div className="variational-session-status" aria-live="polite">
      {view ? renderStatus(view) : <p>{busy === 'loading' ? '正在读取账户状态…' : '尚未读取账户状态'}</p>}
    </div>
    <form className="variational-session-form variational-session-stack" onSubmit={event => { event.preventDefault(); save(); }}>
      {fields.map(field => <div className="variational-session-field" key={field.key}>
        <label htmlFor={`${id}-${field.idSuffix ?? field.key}`}>{field.label}</label>
        <input
          ref={node => { if (node) inputs.current.set(field.key, node); else inputs.current.delete(field.key); }}
          id={`${id}-${field.idSuffix ?? field.key}`} name={field.name} type={field.secret ? 'password' : 'text'}
          inputMode={field.inputMode} autoComplete={field.secret ? 'new-password' : 'off'} autoCapitalize="none"
          spellCheck={false} maxLength={field.maxLength} placeholder={field.placeholder}
          required={field.required !== false} aria-describedby={`${id}-help`} disabled={disabled} onChange={changed}
        />
      </div>)}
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

type Props = { venue: NativeAccountVenue; id: string; onClose: () => void; onSaved: () => void; onExpired: () => void };

export function VenueAccountForm({ venue, id, onClose, onSaved, onExpired }: Props) {
  const spec = VENUE_ACCOUNT_SPECS[venue];
  const fields = useMemo<readonly NativeAccountField[]>(() => spec.fields.map(field => ({ ...field, name: `${venue}-account-${field.key}` })), [spec.fields, venue]);
  const parseView = useMemo(() => parseVenueAccountView(venue), [venue]);
  return <NativeAccountCard<VenueAccountView>
    id={id} name={spec.name} help={spec.help} endpoint={spec.endpoint} removeEndpoint={spec.removeEndpoint}
    savedMessage={spec.saved} removeConfirm={spec.removeConfirm} fields={fields} parseView={parseView} buildBody={spec.build}
    onClose={onClose} onSaved={onSaved} onExpired={onExpired}
    renderStatus={view => <>
      <p>{view.available ? VENUE_ACCOUNT_STATUS_LABELS[view.status] : '当前环境无法配置账户'}</p>
      {spec.notice ? <p className="variational-session-warning" role="status">{spec.notice}</p> : null}
      {view.masked.map(item => <p key={item.label}>{item.label}：<span className="mono">{item.value}</span></p>)}
      {view.configured && view.validUntil ? <p>授权到期：{utc(view.validUntil)}</p> : null}
      {view.configured && view.savedAt ? <p>最近保存：{utc(view.savedAt)}</p> : null}
      {view.signerProblem ? <p className="variational-session-warning" role="alert">签名器异常：{view.signerProblem}</p> : null}
      {view.warnings.map(item => <p key={item} className="variational-session-warning">{item}</p>)}
      {view.error ? <p className="variational-session-warning">{view.error}</p> : null}
    </>}
  />;
}
