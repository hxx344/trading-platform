import { Gauge, LoaderCircle } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { stamp } from '../labels.ts';
import { isPreDispatchAuthRejection } from '../shared/pre-dispatch-rejection.ts';
import { Callout, TableEmpty } from '../StateViews.tsx';
import type { LiveResource } from '../use-live-resource.ts';
import { formatUsd } from './overview-model.ts';
import {
  buildClearQuotaBody,
  buildModuleQuotaBody,
  buildScopeQuotaBody,
  clearQuotaConfirmText,
  isQuotaModule,
  L205_ACCOUNT_SCOPE_NOTE,
  L205_MODULE_LABELS,
  L205_QUOTA_MODULES,
  L205_QUOTAS_PATH,
  L205_SCOPE_LABELS,
  parseNotionalInput,
  parseQuotaRows,
  quotaScopeText,
  quotaUsageLevel,
  quotaUsageText,
  type L205PanelData,
  type L205QuotaRow,
} from './l205-quota-form.ts';

type Notice = { tone: 'success' | 'warning' | 'error'; text: string };

interface Props {
  res: LiveResource<L205PanelData>;
  unavailable: string | null;
  /** 折叠时不读取额度，展开后才订阅 GET /api/risk/l205。 */
  open: boolean;
  onToggle: (open: boolean) => void;
  /** 总览快照里的额度项数，折叠时显示。 */
  quotaCount: number | null;
  onExpired: () => void;
}

function Shell({ open, onToggle, meta, children }: { open: boolean; onToggle: (open: boolean) => void; meta?: ReactNode; children: ReactNode }) {
  return (
    <details className="panel lq-panel" data-l205-quota-panel="" open={open} onToggle={event => onToggle(event.currentTarget.open)}>
      <summary className="panel-heading">
        <h2><Gauge size={15} aria-hidden="true" />L205 额度</h2>
        <span className="ov-panel-meta">{meta}<span className="lq-toggle">{open ? '收起' : '展开设置'}</span></span>
      </summary>
      {open ? children : null}
    </details>
  );
}

const WRITE_TIMEOUT_MS = 12_000;

export function L205QuotaPanel({ res, unavailable, open, onToggle, quotaCount, onExpired }: Props) {
  const { data, status, error, refresh, commit } = res;
  const { confirm, isAlive } = useDialogGuard();
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  // 每行的编辑草稿按 scopeId 保存，轮询不会覆盖。
  const [rowDrafts, setRowDrafts] = useState<Record<string, string>>({});
  const [newModule, setNewModule] = useState<string>(L205_QUOTA_MODULES[0]);
  const [newLimit, setNewLimit] = useState('');

  const countMeta = data ? <span>{data.quotas.length} 项上限</span> : quotaCount !== null ? <span>{quotaCount} 项上限</span> : null;
  if (unavailable) {
    return (
      <Shell open={open} onToggle={onToggle} meta={<span>已降级</span>}>
        <p className="panel-note" data-l205-quota-unavailable="">{unavailable}</p>
        <TableEmpty>本块已降级，总览其他内容不受影响。</TableEmpty>
      </Shell>
    );
  }
  if (!open || !data) {
    return (
      <Shell open={open} onToggle={onToggle} meta={countMeta}>
        {status === 'error' || status === 'offline' ? (
          <div className="panel-body">
            <Callout tone="error" action={{ label: '重试读取', onClick: () => void refresh() }}>
              L205 额度暂时无法读取：{error?.message ?? '网络离线'}
            </Callout>
          </div>
        ) : <TableEmpty>正在读取 L205 额度…</TableEmpty>}
      </Shell>
    );
  }

  const panel = data;
  const readFailed = status === 'error' || status === 'offline';
  const writeBlocked = busy || readFailed || !panel.storeAvailable;
  const newParsed = parseNotionalInput(newLimit);
  const existingModule = panel.quotas.find(row => row.scopeKind === 'module' && row.module === newModule) ?? null;

  async function write(body: object, success: string, after?: () => void) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const reply = await api<{ quotas?: unknown }>(L205_QUOTAS_PATH, { body, timeoutMs: WRITE_TIMEOUT_MS });
      const quotas = parseQuotaRows(reply?.quotas);
      if (Array.isArray(reply?.quotas)) commit({ ...panel, quotas });
      void refresh();
      after?.();
      setNotice({ tone: 'success', text: success });
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) onExpired();
      const answered = isPreDispatchAuthRejection(failure) || (failure instanceof ApiError && failure.status !== 502 && failure.status !== 504
        && !(failure.status === 503 && !failure.code));
      void refresh();
      setNotice(answered
        ? { tone: 'error', text: failure instanceof Error ? failure.message : '保存失败' }
        : { tone: 'warning', text: `结果未知：${failure instanceof Error ? failure.message : String(failure)}。输入已保留，请核对下方最新额度后再决定是否重试。` });
    } finally {
      busyRef.current = false;
      if (isAlive()) setBusy(false);
    }
  }

  function saveRow(row: L205QuotaRow) {
    const parsed = parseNotionalInput(rowDrafts[row.scopeId] ?? '');
    if (!parsed.ok) { setNotice({ tone: 'error', text: parsed.message }); return; }
    void write(buildScopeQuotaBody(row.scopeId, parsed.value), `已更新「${quotaScopeText(row)}」上限为 ${formatUsd(parsed.value)}。`, () => {
      setRowDrafts(prev => { const next = { ...prev }; delete next[row.scopeId]; return next; });
    });
  }

  async function clearRow(row: L205QuotaRow) {
    if (!await confirm(clearQuotaConfirmText(row), { title: '清除 L205 名义上限', confirmLabel: '确认清除', tone: 'danger' })) return;
    if (!isAlive()) return;
    void write(buildClearQuotaBody(row.scopeId), `已清除「${quotaScopeText(row)}」的上限，该范围不再限额。`, () => {
      setRowDrafts(prev => { const next = { ...prev }; delete next[row.scopeId]; return next; });
    });
  }

  function saveModule() {
    if (!isQuotaModule(newModule)) return;
    if (!newParsed.ok) { setNotice({ tone: 'error', text: newParsed.message }); return; }
    void write(buildModuleQuotaBody(newModule, newParsed.value), `已设置「${L205_MODULE_LABELS[newModule]}」策略上限 ${formatUsd(newParsed.value)}。`, () => setNewLimit(''));
  }

  return (
    <Shell open={open} onToggle={onToggle} meta={<>{readFailed ? <span className="warn-text">刷新失败，显示上次结果</span> : null}{countMeta}</>}>
      <div className="panel-body">
        {!panel.storeAvailable ? (
          <Callout tone="error">额度库不可用，新开仓已被拦截，暂不能修改上限。{panel.storeError ? `原因：${panel.storeError}` : ''}</Callout>
        ) : panel.failClosed ? (
          <Callout tone="warning">L205 仲裁当前处于保护态，新开仓会被拦截；额度仍可修改。</Callout>
        ) : null}
        <p className="muted">名义额度在预览或开仓前预留，平仓和减仓不受限。未设置任何上限的范围不额外拦截。</p>

        {panel.quotas.length > 0 ? (
          <div className="table-wrap">
            <table className="data lq-table" data-l205-quota-table="">
              <thead><tr><th>范围</th><th>对象</th><th>占用 / 上限</th><th>剩余</th><th>在途预留</th><th>修改上限（美元）</th><th>操作</th></tr></thead>
              <tbody>
                {panel.quotas.map(row => {
                  const level = quotaUsageLevel(row);
                  const text = rowDrafts[row.scopeId];
                  const parsed = text === undefined ? null : parseNotionalInput(text);
                  const inputId = `lq-input-${row.scopeId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
                  return (
                    <tr key={row.scopeId} data-l205-quota-row={row.scopeId}>
                      <td>{L205_SCOPE_LABELS[row.scopeKind]}</td>
                      <td className="lq-scope">
                        <span className={row.scopeKind === 'module' ? '' : 'mono'}>{quotaScopeText(row)}</span>
                        {row.updatedAt ? <small className="muted">更新于 {stamp(row.updatedAt)}</small> : null}
                      </td>
                      <td className={`num ${level === 'danger' ? 'err' : level === 'warn' ? 'warn-text' : ''}`}>{quotaUsageText(row)}</td>
                      <td className="num">{row.remainingNotionalUsd === null ? '未知' : formatUsd(row.remainingNotionalUsd)}</td>
                      <td className="num">{row.activeReservations ?? '未知'}</td>
                      <td>
                        <label className="visually-hidden" htmlFor={inputId}>{quotaScopeText(row)} 的新上限</label>
                        <input
                          id={inputId}
                          className="lq-input"
                          type="text"
                          inputMode="decimal"
                          autoComplete="off"
                          placeholder={String(row.maxNotionalUsd)}
                          value={text ?? ''}
                          disabled={busy}
                          aria-invalid={parsed && !parsed.ok ? 'true' : undefined}
                          onChange={event => setRowDrafts(prev => ({ ...prev, [row.scopeId]: event.target.value }))}
                        />
                      </td>
                      <td className="lq-actions">
                        <button type="button" className="button secondary" data-l205-quota-save={row.scopeId} disabled={writeBlocked || !parsed?.ok} onClick={() => saveRow(row)}>保存</button>
                        <button type="button" className="button danger" data-l205-quota-clear={row.scopeId} disabled={writeBlocked} onClick={() => void clearRow(row)}>清除</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : <TableEmpty>尚未设置任何名义上限，所有范围都不额外限额。</TableEmpty>}

        <form className="lq-form" onSubmit={event => { event.preventDefault(); if (!writeBlocked) saveModule(); }}>
          <fieldset className="lq-fieldset">
            <legend>按策略设置上限</legend>
            <label className="lb-field">
              <span>策略</span>
              <select data-l205-quota-module="" value={newModule} disabled={busy} onChange={event => setNewModule(event.target.value)}>
                {L205_QUOTA_MODULES.map(key => <option key={key} value={key}>{L205_MODULE_LABELS[key]}</option>)}
              </select>
            </label>
            <label className="lb-field">
              <span>名义上限（美元）</span>
              <input
                type="text"
                inputMode="decimal"
                autoComplete="off"
                data-l205-quota-limit=""
                value={newLimit}
                disabled={busy}
                aria-invalid={newLimit && !newParsed.ok ? 'true' : undefined}
                onChange={event => setNewLimit(event.target.value)}
              />
            </label>
            <button type="submit" className="button primary" data-l205-quota-submit="" disabled={writeBlocked || !newParsed.ok}>
              {existingModule ? '更新上限' : '设置上限'}
            </button>
            {busy ? <LoaderCircle size={15} className="spin" aria-label="提交中" /> : null}
          </fieldset>
          <small className={newLimit && !newParsed.ok ? 'err' : 'muted'}>
            {newLimit && !newParsed.ok ? newParsed.message
              : existingModule ? `该策略已有上限 ${formatUsd(existingModule.maxNotionalUsd)}，提交将覆盖。` : '大于 0 且不超过 1,000,000,000 美元，最多两位小数。'}
          </small>
        </form>
        <p className="muted" data-l205-account-note="">{L205_ACCOUNT_SCOPE_NOTE}</p>

        {notice ? <Callout tone={notice.tone}><span data-l205-quota-notice="">{notice.text}</span></Callout> : null}
      </div>
    </Shell>
  );
}
