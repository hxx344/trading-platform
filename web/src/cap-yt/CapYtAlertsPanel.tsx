// Cap YT 飞书监控与告警直展面板（挂载在 #/cap-yt/alerts，docs/cap-yt.md）。
// 遵循 L089：编辑器草稿与 baseRevision 乐观锁托管在父页，切离本页签即停 15s 轮询，切回保留未保存编辑；零内联样式，严格 CSP。
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import {
  countActiveCapYtAlertRules,
  type CapYtAlertConfig,
  type CapYtAlertsView,
} from '../../../src/cap-yt/alerts.ts';
import type { CapYtAlertsSummary } from '../../../src/cap-yt/model.ts';
import { api, ApiError } from '../api.ts';
import {
  CAP_YT_ALERTS_CONFIG_PATH,
  CAP_YT_ALERTS_PATH,
  CAP_YT_ALERTS_REFRESH_MS,
  CAP_YT_ALERTS_TEST_PATH,
  CAP_YT_ALERTS_WRITE_TIMEOUT_MS,
  capYtAlertConfigToDraft,
  capYtAlertDeliveredLabel,
  capYtAlertDeliveredTone,
  capYtAlertDraftDirty,
  capYtAlertDraftToConfig,
  capYtAlertKindLabel,
  capYtAlertSeverityLabel,
  capYtAlertSeverityTone,
  parseCapYtAlertsView,
  type CapYtAlertDraft,
} from './cap-yt-alerts-form.ts';
import { CAP_YT_READ_TIMEOUT_MS, fmtCompactNum, fmtDateTime } from './cap-yt-form.ts';
import { TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';

export interface CapYtAlertEditorState {
  baseRevision: number;
  baseConfig: CapYtAlertConfig;
  draft: CapYtAlertDraft;
}

interface Props {
  summary?: CapYtAlertsSummary;
  editor: CapYtAlertEditorState | null;
  staleConflict: boolean;
  onEditorChange: Dispatch<SetStateAction<CapYtAlertEditorState | null>>;
  onStaleConflictChange: Dispatch<SetStateAction<boolean>>;
  onExpired: () => void;
  onSaved: () => void;
}

function fmtAlertMetric(kind: CapYtAlertsView['history'][number]['kind'], value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (kind === 'implied_apy_high' || kind === 'implied_apy_low' || kind === 'underlying_apy_high' || kind === 'underlying_apy_low') {
    return `${value.toFixed(2)}%`;
  }
  if (kind === 'morpho_new_market' || kind === 'morpho_liquidity_active') {
    return `$${fmtCompactNum(value, 2)}`;
  }
  return `${fmtCompactNum(value, 2)} PT`;
}

export function CapYtAlertsPanel({
  summary,
  editor,
  staleConflict,
  onEditorChange,
  onStaleConflictChange,
  onExpired,
  onSaved,
}: Props) {
  const alerts = useLiveResource<CapYtAlertsView>(CAP_YT_ALERTS_PATH, {
    intervalMs: CAP_YT_ALERTS_REFRESH_MS,
    timeoutMs: CAP_YT_READ_TIMEOUT_MS,
    enabled: true,
    parse: parseCapYtAlertsView,
    onExpired,
  });

  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const savingRef = useRef(false);
  savingRef.current = saving;
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const data = alerts.data;
  const dirty = editor !== null && capYtAlertDraftDirty(editor.draft, editor.baseConfig);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const remoteChanged = Boolean(editor && data && data.revision !== editor.baseRevision);

  useEffect(() => {
    if (!data) return;
    if (!editor || (!dirtyRef.current && !savingRef.current && editor.baseRevision !== data.revision)) {
      onEditorChange({ baseRevision: data.revision, baseConfig: data.config, draft: capYtAlertConfigToDraft(data.config) });
      onStaleConflictChange(false);
    }
  }, [data, editor, onEditorChange, onStaleConflictChange]);

  const setDraft = (next: CapYtAlertDraft) => {
    onEditorChange(prev => (prev ? { ...prev, draft: next } : prev));
  };

  async function save() {
    if (!editor || !data || savingRef.current) return;
    const parsed = capYtAlertDraftToConfig(editor.draft);
    if ('error' in parsed) {
      setNotice({ tone: 'error', text: parsed.error });
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setNotice(null);
    onStaleConflictChange(false);
    try {
      const updated = await api<CapYtAlertsView>(CAP_YT_ALERTS_CONFIG_PATH, {
        body: { expectedRevision: editor.baseRevision, config: parsed.config },
        timeoutMs: CAP_YT_ALERTS_WRITE_TIMEOUT_MS,
      });
      onEditorChange({ baseRevision: updated.revision, baseConfig: updated.config, draft: capYtAlertConfigToDraft(updated.config) });
      onStaleConflictChange(false);
      if (mountedRef.current) {
        alerts.commit(updated);
        setNotice({
          tone: 'info',
          text: updated.config.enabled ? '已保存并启用飞书告警（每 30 秒自动巡检）。' : '已保存告警配置（未启用）。',
        });
      }
      onSaved();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onExpired();
      if (error instanceof ApiError && error.status === 409) onStaleConflictChange(true);
      if (mountedRef.current) {
        setNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }

  async function reloadLatest() {
    if (reloading || savingRef.current) return;
    setReloading(true);
    setNotice(null);
    try {
      const latest = await api<CapYtAlertsView>(CAP_YT_ALERTS_PATH, { timeoutMs: CAP_YT_READ_TIMEOUT_MS });
      onEditorChange({ baseRevision: latest.revision, baseConfig: latest.config, draft: capYtAlertConfigToDraft(latest.config) });
      onStaleConflictChange(false);
      if (mountedRef.current) {
        alerts.commit(latest);
        setNotice({ tone: 'info', text: '已载入最新告警设置。' });
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onExpired();
      if (mountedRef.current) {
        setNotice({ tone: 'error', text: `载入最新设置失败：${error instanceof Error ? error.message : String(error)}` });
      }
    } finally {
      if (mountedRef.current) setReloading(false);
    }
  }

  async function sendTest() {
    if (testing) return;
    setTesting(true);
    setNotice(null);
    try {
      const reply = await api<{ ok: true; robot: string; sentAt: number }>(CAP_YT_ALERTS_TEST_PATH, {
        body: {},
        timeoutMs: CAP_YT_ALERTS_WRITE_TIMEOUT_MS,
      });
      if (mountedRef.current) {
        setNotice({ tone: 'info', text: `已发送测试卡片到「${reply.robot}」（${fmtDateTime(reply.sentAt)}）。` });
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onExpired();
      if (mountedRef.current) {
        setNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      if (mountedRef.current) setTesting(false);
    }
  }

  const effectiveEnabled = data ? data.config.enabled : (summary?.enabled ?? false);
  const effectiveScanOk = data
    ? ((!data.scan.ptActive || data.scan.ptOk) && (!data.scan.morphoCreateActive || data.scan.morphoCreateOk))
    : (summary?.scanOk ?? true);
  const activeCount = data ? countActiveCapYtAlertRules(data.config) : (summary?.activeRuleCount ?? 0);
  const draft = editor?.draft ?? null;
  const inputsDisabled = saving || reloading || Boolean(data && !data.storageAvailable);
  const disableSave = !data || !data.storageAvailable || saving || reloading || !dirty;

  return <section className="panel capyt-panel capyt-alerts-panel" aria-label="飞书监控与告警">
    <div className="section-head">
      <div className="capyt-alerts-title">
        <h2>飞书监控与告警</h2>
        <span className="capyt-meta">Morpho 借贷池部署/放量、PT-stcUSD 大额买入、Pendle APY 达阈值时推送飞书</span>
      </div>
      <div className="capyt-alerts-summary-right">
        <span className={`capyt-pill ${effectiveEnabled ? (effectiveScanOk ? 'ok' : 'err') : 'muted'}`}>
          {effectiveEnabled
            ? (effectiveScanOk ? `已开启 · ${activeCount} 项` : '已开启 · 扫描异常')
            : '未开启'}
        </span>
      </div>
    </div>

    <div className="capyt-alerts-body">
      {alerts.error ? <p className="capyt-note err" role="status">读取告警设置失败：{alerts.error.message}</p> : null}
      {data && !data.storageAvailable ? (
        <p className="capyt-note err">{data.storageError ?? '本地库不可用，暂无法保存设置。'}</p>
      ) : null}
      {data && !data.robotAvailable ? (
        <p className="capyt-meta">
          未配置飞书监控机器人（<code>secrets.json</code> 缺 <code>feishuMonitor</code> 或 <code>feishu</code>），触发告警仅记录在下方历史中、不推送飞书。
        </p>
      ) : null}
      {(remoteChanged && dirty) || staleConflict ? (
        <p className="capyt-note err" role="status">告警配置已在别处更新，请先载入最新设置再保存。</p>
      ) : null}

      {data && draft ? <>
        <div className="capyt-alerts-toggles">
          <label className="capyt-check">
            <input
              type="checkbox"
              disabled={inputsDisabled}
              checked={draft.enabled}
              onChange={e => setDraft({ ...draft, enabled: e.target.checked })}
            />
            <span>启用飞书告警{data.robotName ? `（推送到 ${data.robotName}）` : ''}</span>
          </label>
          <label className="capyt-check">
            <input
              type="checkbox"
              disabled={inputsDisabled}
              checked={draft.morphoNewMarketEnabled}
              onChange={e => setDraft({ ...draft, morphoNewMarketEnabled: e.target.checked })}
            />
            <span>发现新 Morpho PT-stcUSD 借贷池时提醒</span>
          </label>
          <label className="capyt-check">
            <input
              type="checkbox"
              disabled={inputsDisabled}
              checked={draft.notifyRecovery}
              onChange={e => setDraft({ ...draft, notifyRecovery: e.target.checked })}
            />
            <span>退出告警区间后推送恢复通知</span>
          </label>
        </div>

        {data.scan.ptActive || data.scan.morphoCreateActive ? (
          <div className="capyt-pills" role="status" aria-label="链上事件扫描状态">
            {data.scan.ptActive ? <>
              <span className={`capyt-pill ${data.scan.ptOk ? 'ok' : 'err'}`} title={data.scan.ptError ?? undefined}>
                PT 买入扫描：{data.scan.ptOk ? '正常' : (data.scan.ptError ?? '异常')}
              </span>
              <span className="capyt-pill muted">
                已扫区块 {data.scan.ptLastScannedBlock ? `#${data.scan.ptLastScannedBlock}` : '等待基线'}
              </span>
              {data.scan.ptOk && data.scan.ptLastScannedBlock !== null && !alerts.error
                ? <span className="capyt-pill muted">
                    近 5 分钟净买 {fmtCompactNum(data.scan.window5mBoughtPt, 1)} PT（{data.scan.window5mTxCount} 笔）
                  </span>
                : <span className="capyt-pill err">
                    {!alerts.error && data.scan.window5mBoughtPt > 0
                      ? `近 5 分钟净买至少 ${fmtCompactNum(data.scan.window5mBoughtPt, 1)} PT · 数据不完整`
                      : '近 5 分钟净买暂不可用'}
                  </span>}
              {data.scan.ptTruncated ? <span className="capyt-pill err">中断过久，仅补扫最近 120 块</span> : null}
            </> : null}
            {data.scan.morphoCreateActive ? (
              <span className={`capyt-pill ${data.scan.morphoCreateOk ? 'ok' : 'err'}`} title={data.scan.morphoCreateError ?? undefined}>
                Morpho 建池扫描：{data.scan.morphoCreateOk
                  ? (data.scan.morphoCreateLastScannedBlock ? `#${data.scan.morphoCreateLastScannedBlock}` : '等待基线')
                  : (data.scan.morphoCreateError ?? '异常')}
              </span>
            ) : null}
          </div>
        ) : null}

        <div className="capyt-alert-groups">
          <fieldset className="capyt-alert-group">
            <legend>Pendle APY 阈值</legend>
            <div className="capyt-alert-group-grid">
              <label className="capyt-field">
                <span>Implied APY 上限 %（≥ 触发，留空关闭）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.impliedApyHighPct}
                  placeholder="16"
                  onChange={e => setDraft({ ...draft, impliedApyHighPct: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>Implied APY 下限 %（≤ 触发，留空关闭）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.impliedApyLowPct}
                  placeholder="9.5"
                  onChange={e => setDraft({ ...draft, impliedApyLowPct: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>Underlying APY 上限 %（选填）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.underlyingApyHighPct}
                  placeholder="留空关闭"
                  onChange={e => setDraft({ ...draft, underlyingApyHighPct: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>Underlying APY 下限 %（选填）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.underlyingApyLowPct}
                  placeholder="留空关闭"
                  onChange={e => setDraft({ ...draft, underlyingApyLowPct: e.target.value })}
                />
              </label>
            </div>
          </fieldset>

          <fieldset className="capyt-alert-group">
            <legend>Morpho 与大额买 PT</legend>
            <div className="capyt-alert-group-grid">
              <label className="capyt-field">
                <span>Morpho 池存款激活门槛 USD（留空关闭）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.morphoSupplyMinUsd}
                  placeholder="100000"
                  onChange={e => setDraft({ ...draft, morphoSupplyMinUsd: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>单笔大额买 PT 阈值 PT（留空关闭）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.ptBuyTxMinPt}
                  placeholder="250000"
                  onChange={e => setDraft({ ...draft, ptBuyTxMinPt: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>5 分钟累计买 PT 阈值 PT（留空关闭）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.ptBuy5mMinPt}
                  placeholder="500000"
                  onChange={e => setDraft({ ...draft, ptBuy5mMinPt: e.target.value })}
                />
              </label>
            </div>
          </fieldset>

          <fieldset className="capyt-alert-group">
            <legend>防抖与恢复策略</legend>
            <div className="capyt-alert-group-grid">
              <label className="capyt-field">
                <span>同规则冷却时间（分钟）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.cooldownMinutes}
                  placeholder="30"
                  onChange={e => setDraft({ ...draft, cooldownMinutes: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>恢复重武装回差（% / 百分点）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.hysteresisPct}
                  placeholder="0.5"
                  onChange={e => setDraft({ ...draft, hysteresisPct: e.target.value })}
                />
              </label>
            </div>
          </fieldset>
        </div>

        <div className="capyt-alerts-actions">
          <button type="button" className="button primary sm" disabled={disableSave} onClick={() => void save()}>
            {saving ? '保存中…' : '保存告警设置'}
          </button>
          <button
            type="button"
            className="button secondary sm"
            disabled={!dirty || saving || reloading}
            onClick={() => {
              if (!editor) return;
              onEditorChange({ ...editor, draft: capYtAlertConfigToDraft(editor.baseConfig) });
              setNotice(null);
            }}
          >
            撤销修改
          </button>
          {remoteChanged || staleConflict ? (
            <button type="button" className="button secondary sm" disabled={reloading || saving} onClick={() => void reloadLatest()}>
              {reloading ? '载入中…' : '载入最新设置'}
            </button>
          ) : null}
          <button
            type="button"
            className="button secondary sm"
            disabled={testing || !data.robotAvailable}
            onClick={() => void sendTest()}
          >
            {testing ? '发送中…' : '发送测试通知'}
          </button>
        </div>

        {notice ? (
          <p className={`capyt-note ${notice.tone === 'error' ? 'err' : ''}`} role="status">{notice.text}</p>
        ) : null}

        <div className="capyt-alerts-history">
          <div className="section-head">
            <h3>最近告警记录</h3>
            <span className="capyt-meta">最多保留 100 条 · 仅公开市场信息，不含个人地址或仓位</span>
          </div>
          <div className="capyt-table-wrap">
            {data.history.length === 0 ? (
              <TableEmpty>暂无触发记录</TableEmpty>
            ) : (
              <table className="data">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>类型</th>
                    <th>级别</th>
                    <th className="num">触发值 / 阈值</th>
                    <th>推送</th>
                    <th>详情</th>
                  </tr>
                </thead>
                <tbody>
                  {data.history.map(item => (
                    <tr key={item.id}>
                      <td className="num">{fmtDateTime(item.at)}</td>
                      <td><strong>{capYtAlertKindLabel(item.kind)}</strong></td>
                      <td>
                        <span className={`capyt-badge ${capYtAlertSeverityTone(item.severity)}`}>
                          {capYtAlertSeverityLabel(item.severity)}
                        </span>
                      </td>
                      <td className="num">
                        {fmtAlertMetric(item.kind, item.value)}
                        {item.threshold !== null ? ` / ${fmtAlertMetric(item.kind, item.threshold)}` : ''}
                      </td>
                      <td>
                        <span className={`capyt-badge ${capYtAlertDeliveredTone(item.delivered)}`}>
                          {capYtAlertDeliveredLabel(item.delivered)}
                        </span>
                      </td>
                      <td className="capyt-alert-msg">{item.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </> : (
        <TableEmpty>{alerts.status === 'loading' ? '正在加载告警设置…' : '暂未读取到告警配置'}</TableEmpty>
      )}
    </div>
  </section>;
}
