// Apyx 监控飞书告警折叠面板（挂载在「行情监控」页签，docs/apyx.md）。
// 遵循 L089：草稿绑定 baseRevision 乐观锁，后台轮询不覆盖未保存编辑；保存成功后立即 commit(updated) 淘汰旧读取；零内联样式。
import { ChevronDown } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  countActiveApyxAlertRules,
  type ApyxAlertConfig,
  type ApyxAlertsSummary,
  type ApyxAlertsView,
} from '../../src/apyx/alerts.ts';
import { api, ApiError } from './api.ts';
import {
  APYX_ALERTS_PATH,
  APYX_ALERTS_REFRESH_MS,
  APYX_ALERTS_TEST_PATH,
  APYX_ALERTS_WRITE_TIMEOUT_MS,
  apyxAlertConfigToDraft,
  apyxAlertDeliveredLabel,
  apyxAlertDraftDirty,
  apyxAlertDraftToConfig,
  apyxAlertKindLabel,
  apyxAlertSeverityLabel,
  apyxAlertSeverityTone,
  type ApyxAlertDraft,
} from './apyx-alerts-form.ts';
import { APYX_READ_TIMEOUT_MS, fmtCompactAmount, fmtDateTime } from './apyx-form.ts';
import { useLiveResource } from './use-live-resource.ts';

interface Props {
  summary?: ApyxAlertsSummary;
  onExpired: () => void;
  onSaved: () => void;
}

export function ApyxAlertsPanel({ summary, onExpired, onSaved }: Props) {
  const [open, setOpen] = useState(false);
  const alerts = useLiveResource<ApyxAlertsView>(APYX_ALERTS_PATH, {
    intervalMs: APYX_ALERTS_REFRESH_MS,
    timeoutMs: APYX_READ_TIMEOUT_MS,
    enabled: open,
    onExpired,
  });

  const [editor, setEditor] = useState<{ baseRevision: number; baseConfig: ApyxAlertConfig; draft: ApyxAlertDraft } | null>(null);
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const savingRef = useRef(false);
  savingRef.current = saving;

  const data = alerts.data;
  const dirty = editor !== null && apyxAlertDraftDirty(editor.draft, editor.baseConfig);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const remoteChanged = Boolean(editor && data && data.revision !== editor.baseRevision);

  useEffect(() => {
    if (!data) return;
    if (!editor || (!dirtyRef.current && !savingRef.current && editor.baseRevision !== data.revision)) {
      setEditor({ baseRevision: data.revision, baseConfig: data.config, draft: apyxAlertConfigToDraft(data.config) });
      setStaleConflict(false);
    }
  }, [data, editor]);

  const setDraft = (next: ApyxAlertDraft) => {
    setEditor(prev => (prev ? { ...prev, draft: next } : prev));
  };

  async function save() {
    if (!editor || !data || savingRef.current) return;
    const parsed = apyxAlertDraftToConfig(editor.draft);
    if ('error' in parsed) {
      setNotice({ tone: 'error', text: parsed.error });
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setNotice(null);
    setStaleConflict(false);
    try {
      const updated = await api<ApyxAlertsView>(APYX_ALERTS_PATH, {
        body: { expectedRevision: editor.baseRevision, config: parsed.config },
        timeoutMs: APYX_ALERTS_WRITE_TIMEOUT_MS,
      });
      alerts.commit(updated);
      setEditor({ baseRevision: updated.revision, baseConfig: updated.config, draft: apyxAlertConfigToDraft(updated.config) });
      setNotice({
        tone: 'info',
        text: updated.config.enabled ? '已保存并启用（每 30 秒检查一次）。' : '已保存（未启用）。',
      });
      onSaved();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onExpired();
      if (error instanceof ApiError && error.status === 409) setStaleConflict(true);
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function reloadLatest() {
    if (reloading || savingRef.current) return;
    setReloading(true);
    setNotice(null);
    try {
      const latest = await api<ApyxAlertsView>(APYX_ALERTS_PATH, { timeoutMs: APYX_READ_TIMEOUT_MS });
      alerts.commit(latest);
      setEditor({ baseRevision: latest.revision, baseConfig: latest.config, draft: apyxAlertConfigToDraft(latest.config) });
      setStaleConflict(false);
      setNotice({ tone: 'info', text: '已载入最新设置。' });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onExpired();
      setNotice({ tone: 'error', text: `载入最新设置失败：${error instanceof Error ? error.message : String(error)}` });
    } finally {
      setReloading(false);
    }
  }

  async function sendTest() {
    if (testing) return;
    setTesting(true);
    setNotice(null);
    try {
      const reply = await api<{ ok: true; robot: string; sentAt: number }>(APYX_ALERTS_TEST_PATH, {
        body: {},
        timeoutMs: APYX_ALERTS_WRITE_TIMEOUT_MS,
      });
      setNotice({ tone: 'info', text: `已发送测试消息到「${reply.robot}」（${fmtDateTime(reply.sentAt)}）。` });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onExpired();
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setTesting(false);
    }
  }

  const effectiveEnabled = data ? data.config.enabled : (summary?.enabled ?? false);
  const effectiveSwapOk = data ? data.swapScan.ok : (summary?.swapScanOk ?? true);
  const activeCount = data ? countActiveApyxAlertRules(data.config) : (summary?.activeRuleCount ?? 0);
  const draft = editor?.draft ?? null;
  const inputsDisabled = saving || reloading;
  const disabledSave = !data || !data.storageAvailable || saving || reloading || !dirty;

  return <details className="apyx-details apyx-alerts-panel" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="apyx-alerts-summary">
      <ChevronDown size={15} aria-hidden="true" />
      <div className="apyx-alerts-title">
        <span>飞书行情与砸盘监控</span>
        <small>大额砸盘、CR 偏离、协议净值与利率异常时推送飞书</small>
      </div>
      <div className="apyx-pill-row apyx-alerts-summary-right">
        <span className={`apyx-pill ${effectiveEnabled ? (effectiveSwapOk ? 'ok' : 'warn') : 'muted'}`}>
          {effectiveEnabled
            ? (effectiveSwapOk ? `已开启${activeCount > 0 ? ` · ${activeCount} 项` : ''}` : '已开启 · 砸盘扫描异常')
            : '未开启'}
        </span>
      </div>
    </summary>

    <div className="apyx-details-body">
      {alerts.error ? <p className="apyx-num-err" role="status">读取飞书监控设置失败：{alerts.error.message}</p> : null}
      {data && !data.storageAvailable ? (
        <p className="apyx-num-err">{data.storageError ?? '数据库不可用，暂时无法保存设置。'}</p>
      ) : null}
      {data && !data.robotAvailable ? (
        <p className="apyx-ref-foot">
          未配置飞书机器人（<code>secrets.json</code> 缺 <code>feishuMonitor</code> 或 <code>feishu</code>），告警只记录、不推送。
        </p>
      ) : null}
      {remoteChanged && dirty ? (
        <p className="apyx-num-err" role="status">设置已在别处更新，请先载入最新设置再保存。</p>
      ) : null}

      {data && draft ? <>
        <div className="apyx-alerts-toggles">
          <label className="apyx-check">
            <input
              type="checkbox"
              disabled={inputsDisabled}
              checked={draft.enabled}
              onChange={e => setDraft({ ...draft, enabled: e.target.checked })}
            />
            <span>启用飞书监控{data.robotName ? `（推送到 ${data.robotName}）` : ''}</span>
          </label>
          <label className="apyx-check">
            <input
              type="checkbox"
              disabled={inputsDisabled}
              checked={draft.sourceStaleEnabled}
              onChange={e => setDraft({ ...draft, sourceStaleEnabled: e.target.checked })}
            />
            <span>RPC 异常超过 5 分钟时告警</span>
          </label>
          <label className="apyx-check">
            <input
              type="checkbox"
              disabled={inputsDisabled}
              checked={draft.subSourceStaleEnabled}
              onChange={e => setDraft({ ...draft, subSourceStaleEnabled: e.target.checked })}
            />
            <span>STRC / Morpho 子数据源断源 ≥ 5 分钟告警</span>
          </label>
          <label className="apyx-check">
            <input
              type="checkbox"
              disabled={inputsDisabled}
              checked={draft.notifyRecovery}
              onChange={e => setDraft({ ...draft, notifyRecovery: e.target.checked })}
            />
            <span>恢复正常后发通知</span>
          </label>
        </div>

        {data.swapScan.active ? (
          <div className="apyx-pill-row" role="status" aria-label="Curve 大额砸盘扫描状态">
            <span className={`apyx-pill ${data.swapScan.ok ? 'ok' : 'err'}`}>
              砸盘扫描 {data.swapScan.ok ? '正常' : '异常'}
            </span>
            <span className="apyx-pill muted">
              已扫区块 {data.swapScan.lastScannedBlock ? `#${data.swapScan.lastScannedBlock}` : '等待基线'}
            </span>
            <span className="apyx-pill muted">
              近 5 分钟卖出 {fmtCompactAmount(data.swapScan.window5mSoldApxUsd)} apxUSD（{data.swapScan.window5mTxCount} 笔）
            </span>
            {data.swapScan.truncated ? <span className="apyx-pill warn">中断过久，只补扫最近 120 块</span> : null}
            {data.swapScan.error ? <span className="apyx-num-err">{data.swapScan.error}</span> : null}
          </div>
        ) : null}

        <div className="apyx-form-grid">
          <div className="apyx-field">
            <label htmlFor="apyx-alert-dump-tx">单笔砸盘 ≥ apxUSD（留空关闭）</label>
            <input
              id="apyx-alert-dump-tx"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.dumpTxApxUsd}
              onChange={e => setDraft({ ...draft, dumpTxApxUsd: e.target.value })}
              placeholder="100000"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-dump-5m">5 分钟累计砸盘 ≥ apxUSD（留空关闭）</label>
            <input
              id="apyx-alert-dump-5m"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.dump5mApxUsd}
              onChange={e => setDraft({ ...draft, dump5mApxUsd: e.target.value })}
              placeholder="300000"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-live-disc">apxUSD 低于实时理论 CR ≥ %（留空关闭）</label>
            <input
              id="apyx-alert-live-disc"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.liveCrDiscountPct}
              onChange={e => setDraft({ ...draft, liveCrDiscountPct: e.target.value })}
              placeholder="4"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-live-prem">apxUSD 高于实时理论 CR ≥ %（留空关闭）</label>
            <input
              id="apyx-alert-live-prem"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.liveCrPremiumPct}
              onChange={e => setDraft({ ...draft, liveCrPremiumPct: e.target.value })}
              placeholder="2"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-capped-disc">低于官方 CR ≥ %（留空关闭）</label>
            <input
              id="apyx-alert-capped-disc"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.cappedCrDiscountPct}
              onChange={e => setDraft({ ...draft, cappedCrDiscountPct: e.target.value })}
              placeholder="6"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-cr-floor">官方 CR 跌破（如 0.90，留空关闭）</label>
            <input
              id="apyx-alert-cr-floor"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.cappedCrFloor}
              onChange={e => setDraft({ ...draft, cappedCrFloor: e.target.value })}
              placeholder="0.9"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-cr-drop">官方 CR 单次下跌 ≥ %（留空关闭）</label>
            <input
              id="apyx-alert-cr-drop"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.crRoundDropPct}
              onChange={e => setDraft({ ...draft, crRoundDropPct: e.target.value })}
              placeholder="1"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-apy-disc">apyUSD 低于金库价 ≥ %（留空关闭）</label>
            <input
              id="apyx-alert-apy-disc"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.apyVaultDiscountPct}
              onChange={e => setDraft({ ...draft, apyVaultDiscountPct: e.target.value })}
              placeholder="3"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-curve-min">Curve 池 USDC 占比 ≤ %（留空关闭）</label>
            <input
              id="apyx-alert-curve-min"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.curveUsdcShareMinPct}
              onChange={e => setDraft({ ...draft, curveUsdcShareMinPct: e.target.value })}
              placeholder="15"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-morpho-util">Morpho 利用率 ≥ %（留空关闭）</label>
            <input
              id="apyx-alert-morpho-util"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.morphoUtilMaxPct}
              onChange={e => setDraft({ ...draft, morphoUtilMaxPct: e.target.value })}
              placeholder="95"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-morpho-apy">Morpho 借款年化 ≥（%，留空关闭）</label>
            <input
              id="apyx-alert-morpho-apy"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.morphoBorrowApyMaxPct}
              onChange={e => setDraft({ ...draft, morphoBorrowApyMaxPct: e.target.value })}
              placeholder="40"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-morpho-odev">Morpho 预言机相对现货偏离 ≥（%，留空关闭）</label>
            <input
              id="apyx-alert-morpho-odev"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.morphoOracleDevMaxPct}
              onChange={e => setDraft({ ...draft, morphoOracleDevMaxPct: e.target.value })}
              placeholder="5"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-strc-funding">STRC 极端负资金费年化 ≤ -（%，留空关闭）</label>
            <input
              id="apyx-alert-strc-funding"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.strcNegFundingMaxPct}
              onChange={e => setDraft({ ...draft, strcNegFundingMaxPct: e.target.value })}
              placeholder="40"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-vault-dd">apyUSD 金库净值回撤 ≥（bps，留空关闭）</label>
            <input
              id="apyx-alert-vault-dd"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.apyVaultRateDrawdownBps}
              onChange={e => setDraft({ ...draft, apyVaultRateDrawdownBps: e.target.value })}
              placeholder="1"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-apx-spike">apxUSD 总供给异常增发 ≥（%，留空关闭）</label>
            <input
              id="apyx-alert-apx-spike"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.apxSupplySpikePct}
              onChange={e => setDraft({ ...draft, apxSupplySpikePct: e.target.value })}
              placeholder="10"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-cooldown">同一规则最短间隔（分钟，1–1440）</label>
            <input
              id="apyx-alert-cooldown"
              type="text"
              inputMode="numeric"
              disabled={inputsDisabled}
              value={draft.cooldownMinutes}
              onChange={e => setDraft({ ...draft, cooldownMinutes: e.target.value })}
              placeholder="30"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-alert-hysteresis">再次告警前需回落（百分点，0–20）</label>
            <input
              id="apyx-alert-hysteresis"
              type="text"
              inputMode="decimal"
              disabled={inputsDisabled}
              value={draft.hysteresisPct}
              onChange={e => setDraft({ ...draft, hysteresisPct: e.target.value })}
              placeholder="0.5"
            />
          </div>
        </div>

        <div className="apyx-btn-row">
          <button
            type="button"
            className="button primary"
            disabled={disabledSave}
            title={!data ? '正在读取监控设置' : !data.storageAvailable ? (data.storageError ?? '数据库不可用，暂时无法保存') : !dirty ? '设置未修改' : (saving || reloading) ? '正在同步设置' : undefined}
            data-busy={saving ? '' : undefined}
            onClick={() => void save()}
          >
            {saving ? '保存中…' : '保存设置'}
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={!dirty || inputsDisabled}
            onClick={() => {
              if (editor) {
                setEditor({ ...editor, draft: apyxAlertConfigToDraft(editor.baseConfig) });
                setNotice(null);
                setStaleConflict(false);
              }
            }}
          >
            撤销修改
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={!data.robotAvailable || testing}
            data-busy={testing ? '' : undefined}
            onClick={() => void sendTest()}
          >
            {testing ? '发送中…' : '发送测试飞书'}
          </button>
          {staleConflict || remoteChanged ? (
            <button
              type="button"
              className="button secondary"
              disabled={inputsDisabled}
              onClick={() => void reloadLatest()}
            >
              {reloading ? '载入中…' : '载入最新设置'}
            </button>
          ) : null}
          <span className="apyx-mono-sub">
            {dirty
              ? '有未保存修改'
              : data.updatedAt
                ? `上次保存 ${fmtDateTime(data.updatedAt)}`
                : '使用默认阈值'}
          </span>
        </div>

        {notice ? (
          <p className={notice.tone === 'error' ? 'apyx-num-err' : 'apyx-num-ok'} role="status">
            {notice.text}
          </p>
        ) : null}

        <div className="apyx-alerts-history">
          <div className="apyx-card-head">
            <h3>最近触发记录（最多 100 条）</h3>
            <span className="apyx-mono-sub">共 {data.history.length} 条</span>
          </div>
          {data.history.length > 0 ? (
            <div className="table-wrap">
              <table className="data apyx-table apyx-alert-table" aria-label="Apyx 飞书监控触发历史">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>规则</th>
                    <th>级别</th>
                    <th>投递</th>
                    <th>内容</th>
                  </tr>
                </thead>
                <tbody>
                  {data.history.slice(0, 20).map(item => (
                    <tr key={item.id}>
                      <td className="num">{fmtDateTime(item.at)}</td>
                      <td>{apyxAlertKindLabel(item.kind)}</td>
                      <td>
                        <span className={`apyx-pill ${apyxAlertSeverityTone(item.severity)}`}>
                          {apyxAlertSeverityLabel(item.severity)}
                        </span>
                      </td>
                      <td>{apyxAlertDeliveredLabel(item.delivered)}</td>
                      <td className="apyx-alert-msg">{item.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="apyx-ref-foot">暂无触发记录。</p>
          )}
        </div>
      </> : !alerts.error ? <p className="apyx-ref-foot">正在读取设置…</p> : null}
    </div>
  </details>;
}
