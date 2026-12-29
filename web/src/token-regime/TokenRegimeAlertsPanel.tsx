// 币种阶段研判飞书监控与告警折叠面板（挂载在 #/token-regime，docs/token-regime.md 区域四）。
// 遵循 L089：草稿绑定 baseRevision 乐观锁（409 stale_revision 提示载入最新），零内联 style=，严格 CSP。
import { ChevronDown } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  countActiveTokenRegimeAlertRules,
  WATCHABLE_ALERT_REGIMES,
  type TokenRegimeAlertConfig,
  type TokenRegimeAlertsView,
} from '../../../src/token-regime/alerts.ts';
import type { TokenRegimeAlertsSummary, TokenRegimePhase } from '../../../src/token-regime/types.ts';
import { api, ApiError } from '../api.ts';
import { TableEmpty } from '../StateViews.tsx';
import {
  alertConfigToDraft,
  alertDeliveredLabel,
  alertDraftDirty,
  alertDraftToConfig,
  alertKindLabel,
  alertSeverityLabel,
  fmtDateTime,
  parseTokenRegimeAlerts,
  REGIME_PHASE_META,
  TOKEN_REGIME_ALERTS_CONFIG_PATH,
  TOKEN_REGIME_ALERTS_PATH,
  TOKEN_REGIME_ALERTS_POLL_MS,
  TOKEN_REGIME_ALERTS_TEST_PATH,
  TOKEN_REGIME_READ_TIMEOUT_MS,
  TOKEN_REGIME_WRITE_TIMEOUT_MS,
  type TokenRegimeAlertDraft,
} from './token-regime-form.ts';
import { useLiveResource } from '../use-live-resource.ts';

interface Props {
  summary?: TokenRegimeAlertsSummary;
  onExpired: () => void;
  onSaved: () => void;
}

export function TokenRegimeAlertsPanel({ summary, onExpired, onSaved }: Props) {
  const [open, setOpen] = useState(false);
  const alerts = useLiveResource<TokenRegimeAlertsView>(TOKEN_REGIME_ALERTS_PATH, {
    intervalMs: TOKEN_REGIME_ALERTS_POLL_MS,
    timeoutMs: TOKEN_REGIME_READ_TIMEOUT_MS,
    enabled: open,
    parse: parseTokenRegimeAlerts,
    onExpired,
  });

  const [editor, setEditor] = useState<{
    baseRevision: number;
    baseConfig: TokenRegimeAlertConfig;
    draft: TokenRegimeAlertDraft;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const savingRef = useRef(false);
  savingRef.current = saving;

  const data = alerts.data;
  const dirty = editor !== null && alertDraftDirty(editor.draft, editor.baseConfig);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const mountedRef = useRef(true);
  const reloadingRef = useRef(false);
  const testingRef = useRef(false);
  const editSeqRef = useRef(0);
  const remoteChanged = Boolean(editor && data && data.revision !== editor.baseRevision);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!data) return;
    if (!editor || (!dirtyRef.current && !savingRef.current && !reloadingRef.current && editor.baseRevision !== data.revision)) {
      setEditor({
        baseRevision: data.revision,
        baseConfig: data.config,
        draft: alertConfigToDraft(data.config),
      });
      setStaleConflict(false);
    }
  }, [data, editor]);

  const setDraft = (next: TokenRegimeAlertDraft) => {
    editSeqRef.current += 1;
    setEditor(prev => (prev ? { ...prev, draft: next } : prev));
  };

  const toggleWatchRegime = (phase: TokenRegimePhase) => {
    if (!editor) return;
    const set = new Set(editor.draft.watchRegimes);
    if (set.has(phase)) set.delete(phase);
    else set.add(phase);
    setDraft({ ...editor.draft, watchRegimes: [...set] });
  };

  async function save() {
    if (!editor || !data || savingRef.current || reloadingRef.current) return;
    const parsed = alertDraftToConfig(editor.draft);
    if ('error' in parsed) {
      setNotice({ tone: 'error', text: parsed.error });
      return;
    }
    const saveSeq = editSeqRef.current;
    savingRef.current = true;
    setSaving(true);
    setNotice(null);
    setStaleConflict(false);
    try {
      const updated = parseTokenRegimeAlerts(await api<TokenRegimeAlertsView>(TOKEN_REGIME_ALERTS_CONFIG_PATH, {
        body: { expectedRevision: editor.baseRevision, config: parsed.config },
        timeoutMs: TOKEN_REGIME_WRITE_TIMEOUT_MS,
      }));
      if (!mountedRef.current) return;
      alerts.commit(updated);
      setEditor(prev => ({
        baseRevision: updated.revision,
        baseConfig: updated.config,
        draft: editSeqRef.current === saveSeq || !prev ? alertConfigToDraft(updated.config) : prev.draft,
      }));
      setNotice({
        tone: 'info',
        text: updated.config.enabled ? '已保存并启用币种阶段飞书告警。' : '已保存告警配置（未启用）。',
      });
      onSaved();
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      if (error instanceof ApiError && error.status === 409) setStaleConflict(true);
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }

  async function reloadLatest() {
    if (reloadingRef.current || savingRef.current) return;
    reloadingRef.current = true;
    setReloading(true);
    setNotice(null);
    try {
      const latest = parseTokenRegimeAlerts(await api<TokenRegimeAlertsView>(TOKEN_REGIME_ALERTS_PATH, { timeoutMs: TOKEN_REGIME_READ_TIMEOUT_MS }));
      if (!mountedRef.current) return;
      if (data && latest.revision < data.revision) return;
      alerts.commit(latest);
      editSeqRef.current += 1;
      setEditor({
        baseRevision: latest.revision,
        baseConfig: latest.config,
        draft: alertConfigToDraft(latest.config),
      });
      setStaleConflict(false);
      setNotice({ tone: 'info', text: '已载入最新告警设置。' });
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setNotice({ tone: 'error', text: `载入失败：${error instanceof Error ? error.message : String(error)}` });
    } finally {
      reloadingRef.current = false;
      if (mountedRef.current) setReloading(false);
    }
  }

  async function sendTest() {
    if (testingRef.current) return;
    testingRef.current = true;
    setTesting(true);
    setNotice(null);
    try {
      const reply = await api<{ ok: true; robot: string; sentAt: number }>(TOKEN_REGIME_ALERTS_TEST_PATH, {
        body: {},
        timeoutMs: TOKEN_REGIME_WRITE_TIMEOUT_MS,
      });
      if (!mountedRef.current) return;
      setNotice({ tone: 'info', text: `已发送测试卡片到「${reply.robot}」（${fmtDateTime(reply.sentAt)}）。` });
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      testingRef.current = false;
      if (mountedRef.current) setTesting(false);
    }
  }

  const effectiveEnabled = data ? data.config.enabled : (summary?.enabled ?? false);
  const activeCount = data ? countActiveTokenRegimeAlertRules(data.config) : (summary?.activeRuleCount ?? 0);
  const draft = editor?.draft ?? null;
  const inputsDisabled = saving || reloading || Boolean(data && !data.storageAvailable);
  const disableSave = !data || !data.storageAvailable || saving || reloading || !dirty;

  return (
    <details className="panel token-regime-details token-regime-alerts-panel" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary className="token-regime-alerts-summary">
        <div className="token-regime-alerts-summary-left">
          <ChevronDown size={15} className="token-regime-chevron" aria-hidden="true" />
          <div className="token-regime-alerts-title">
            <strong>区域四 · 飞书监控与异动告警</strong>
            <small>阶段切换、大额充所（剔除 CEX 内部归集）、同集合按币 OI 骤降、高位资金费率坍塌、Alpha 新币与老币洗盘入池提醒</small>
          </div>
        </div>
        <div className="token-regime-alerts-summary-right">
          <span className={`token-regime-pill ${effectiveEnabled ? 'ok' : 'muted'}`}>
            {effectiveEnabled ? `已开启 · ${activeCount} 类规则` : '未开启'}
          </span>
        </div>
      </summary>

      <div className="token-regime-alerts-body">
        {alerts.error ? <p className="panel-note err" role="status">读取告警设置失败：{alerts.error.message}</p> : null}
        {data && !data.storageAvailable ? (
          <p className="panel-note err">{data.storageError ?? '独立 SQLite 不可用，写操作已禁用。'}</p>
        ) : null}
        {data && !data.robotAvailable ? (
          <p className="token-regime-meta">
            {data.robotName
              ? `已配置「${data.robotName}」，告警队列不可用，暂时无法推送告警或发送测试卡片。`
              : <>未配置飞书监控机器人（<code>secrets.json</code> 缺 <code>feishuMonitor</code> 或 <code>feishu</code>），触发告警仅记录在下方历史中。</>}
          </p>
        ) : null}
        {(remoteChanged && dirty) || staleConflict ? (
          <p className="panel-note err" role="status">告警配置已在别处更新（版本号冲突），请先点「载入最新」再保存。</p>
        ) : null}

        {data && draft ? (
          <>
            <div className="token-regime-alerts-toggles">
              <label className="token-regime-check">
                <input
                  type="checkbox"
                  disabled={inputsDisabled}
                  checked={draft.enabled}
                  onChange={e => setDraft({ ...draft, enabled: e.target.checked })}
                />
                <span>启用飞书告警{data.robotAvailable && data.robotName ? `（推送到 ${data.robotName}）` : ''}</span>
              </label>
              <label className="token-regime-check">
                <input
                  type="checkbox"
                  disabled={inputsDisabled}
                  checked={draft.regimeSwitchEnabled}
                  onChange={e => setDraft({ ...draft, regimeSwitchEnabled: e.target.checked })}
                />
                <span>确认阶段切换告警</span>
              </label>
              <label className="token-regime-check">
                <input
                  type="checkbox"
                  disabled={inputsDisabled}
                  checked={draft.fundingCollapseEnabled}
                  onChange={e => setDraft({ ...draft, fundingCollapseEnabled: e.target.checked })}
                />
                <span>高位资金费率坍塌告警</span>
              </label>
              <label className="token-regime-check">
                <input
                  type="checkbox"
                  disabled={inputsDisabled}
                  checked={draft.alphaControlCandidateEnabled}
                  onChange={e => setDraft({ ...draft, alphaControlCandidateEnabled: e.target.checked })}
                />
                <span>Alpha 新币（45–90d）首次入高控盘候选提醒（24h 冷却，默认关闭）</span>
              </label>
              <label className="token-regime-check">
                <input
                  type="checkbox"
                  disabled={inputsDisabled}
                  checked={draft.alphaControlOldWashoutEnabled}
                  onChange={e => setDraft({ ...draft, alphaControlOldWashoutEnabled: e.target.checked })}
                />
                <span>Alpha 老币（&gt;180d）二次窒息洗盘入池提醒（24h 冷却，默认关闭）</span>
              </label>
            </div>

            <div className="token-regime-watch-phases">
              <span className="token-regime-meta">关注目标阶段：</span>
              <div className="token-regime-chip-row">
                {WATCHABLE_ALERT_REGIMES.map(phase => (
                  <label key={phase} className="token-regime-check">
                    <input
                      type="checkbox"
                      disabled={inputsDisabled}
                      checked={draft.watchRegimes.includes(phase)}
                      onChange={() => toggleWatchRegime(phase)}
                    />
                    <span>{REGIME_PHASE_META[phase].shortLabel}</span>
                  </label>
                ))}
              </div>
            </div>

            <div className="token-regime-alerts-grid">
              <label className="token-regime-field">
                <span>单笔大额充所门槛 USD（留空关闭）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.cexInflowSingleMinUsd}
                  placeholder="50000"
                  onChange={e => setDraft({ ...draft, cexInflowSingleMinUsd: e.target.value })}
                />
              </label>
              <label className="token-regime-field">
                <span>1 小时滚动净充所门槛 USD（留空关闭）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.cexInflow1hNetMinUsd}
                  placeholder="150000"
                  onChange={e => setDraft({ ...draft, cexInflow1hNetMinUsd: e.target.value })}
                />
              </label>
              <label className="token-regime-field">
                <span>1h 按币 OI 骤降阈值 %（留空关闭）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.oiDrop1hPct}
                  placeholder="15"
                  onChange={e => setDraft({ ...draft, oiDrop1hPct: e.target.value })}
                />
              </label>
              <label className="token-regime-field">
                <span>4h 按币 OI 骤降阈值 %（留空关闭）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.oiDrop4hPct}
                  placeholder="22"
                  onChange={e => setDraft({ ...draft, oiDrop4hPct: e.target.value })}
                />
              </label>
              <label className="token-regime-field">
                <span>费率高位基线 %/8h</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.fundingCollapseHigh8hPct}
                  placeholder="0.04"
                  onChange={e => setDraft({ ...draft, fundingCollapseHigh8hPct: e.target.value })}
                />
              </label>
              <label className="token-regime-field">
                <span>费率坍塌落差 %/8h</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.fundingCollapseDrop8hPct}
                  placeholder="0.05"
                  onChange={e => setDraft({ ...draft, fundingCollapseDrop8hPct: e.target.value })}
                />
              </label>
              <label className="token-regime-field">
                <span>同类告警冷却（分钟）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.cooldownMinutes}
                  placeholder="30"
                  onChange={e => setDraft({ ...draft, cooldownMinutes: e.target.value })}
                />
              </label>
            </div>

            {notice ? (
              <p className={`panel-note ${notice.tone === 'error' ? 'err' : ''}`} role="status">{notice.text}</p>
            ) : null}

            <div className="token-regime-alerts-actions">
              <button type="button" className="button primary" disabled={disableSave} onClick={save}>
                {saving ? '保存中…' : '保存告警设置'}
              </button>
              <button type="button" className="button secondary" disabled={reloading || saving} onClick={reloadLatest}>
                {reloading ? '载入中…' : '载入最新'}
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={testing || !data.robotAvailable}
                title={!data.robotAvailable ? '请先在飞书告警页或环境变量配置机器人' : undefined}
                onClick={sendTest}
              >
                {testing ? '发送中…' : '发送测试卡片'}
              </button>
              <span className="token-regime-meta">版本 rev {data.revision}</span>
            </div>

            <div className="token-regime-alerts-history">
              <h3>近 100 条触发记录</h3>
              <div className="table-wrap">
                <table className="data">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>币种</th>
                      <th>类型</th>
                      <th>级别</th>
                      <th>投递</th>
                      <th>详情</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.history.length === 0 ? (
                      <tr><td colSpan={6}><TableEmpty>暂无告警触发记录</TableEmpty></td></tr>
                    ) : (
                      data.history.map(row => (
                        <tr key={row.id}>
                          <td className="mono">{fmtDateTime(row.at)}</td>
                          <td><strong>{row.symbol}</strong></td>
                          <td>{alertKindLabel(row.kind)}</td>
                          <td>
                            <span className={`token-regime-badge ${row.severity === 'critical' ? 'danger' : row.severity === 'warning' ? 'warning' : row.severity === 'opportunity' ? 'accent' : 'muted'}`}>
                              {alertSeverityLabel(row.severity)}
                            </span>
                          </td>
                          <td>{alertDeliveredLabel(row.delivered)}</td>
                          <td className="token-regime-wrap-cell">{row.message}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        ) : (
          <p className="token-regime-meta">正在读取告警配置…</p>
        )}
      </div>
    </details>
  );
}
