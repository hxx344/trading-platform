// 跨所资金费套利监控（fundingArb）飞书 Card 2.0 告警配置与历史记录面板（docs/funding-arb.md 第 6、8 节）。
// 遵循 L089 脏草稿保护、expectedRevision 乐观锁（409 重载）、测试卡片 60s 冷却与严格 CSP。
import { BellRing, RefreshCw, Save, Send } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FundingArbAlertsView, FundingArbOppMinGrade } from '../../../src/funding-arb/alerts.ts';
import type { FundingArbCategory, FundingArbVenueId, FundingArbWindow } from '../../../src/funding-arb/types.ts';
import { api, ApiError } from '../api.ts';
import {
  alertConfigDraftDirty,
  alertDeliveredLabel,
  alertKindLabel,
  alertSeverityTone,
  draftFromAlertConfig,
  fmtDateTime,
  FUNDING_ARB_ALERTS_CONFIG_PATH,
  FUNDING_ARB_ALERTS_PATH,
  FUNDING_ARB_ALERTS_POLL_MS,
  FUNDING_ARB_ALERTS_TEST_PATH,
  FUNDING_ARB_READ_TIMEOUT_MS,
  FUNDING_ARB_VENUES,
  parseAlertConfigDraft,
  venueLabel,
  type AlertConfigDraft,
} from './funding-arb-form.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';

interface Props {
  onExpired: () => void;
  onClose?: () => void;
}

export function FundingArbAlertsPanel({ onExpired, onClose }: Props) {
  const alertsRes = useLiveResource<FundingArbAlertsView>(FUNDING_ARB_ALERTS_PATH, {
    intervalMs: FUNDING_ARB_ALERTS_POLL_MS,
    timeoutMs: FUNDING_ARB_READ_TIMEOUT_MS,
    onExpired,
  });

  const data = alertsRes.data;
  const [draft, setDraft] = useState<AlertConfigDraft | null>(null);
  const [baseRevision, setBaseRevision] = useState<number>(0);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error' | 'warning'; text: string; conflict?: boolean } | null>(null);
  const dirtyRef = useRef(false);

  const dirty = useMemo(() => {
    if (!draft || !data) return false;
    return alertConfigDraftDirty(draft, data.config);
  }, [draft, data]);
  dirtyRef.current = dirty;

  // 首次载入或非脏态且版本号变化时同步服务端配置，绝不覆盖用户正在编辑的草稿（L089）
  useEffect(() => {
    if (!data) return;
    if (draft === null || (!dirtyRef.current && data.revision !== baseRevision)) {
      setDraft(draftFromAlertConfig(data.config));
      setBaseRevision(data.revision);
    }
  }, [data, draft, baseRevision]);

  const reloadLatest = useCallback(async () => {
    setFeedback(null);
    try {
      const fresh = await api<FundingArbAlertsView>(FUNDING_ARB_ALERTS_PATH, { timeoutMs: FUNDING_ARB_READ_TIMEOUT_MS });
      alertsRes.commit(fresh);
      setDraft(draftFromAlertConfig(fresh.config));
      setBaseRevision(fresh.revision);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setFeedback({ tone: 'error', text: error instanceof Error ? error.message : '载入最新告警配置失败' });
    }
  }, [alertsRes, onExpired]);

  const resetDraft = useCallback(() => {
    if (!data) return;
    setDraft(draftFromAlertConfig(data.config));
    setBaseRevision(data.revision);
    setFeedback(null);
  }, [data]);

  const toggleCategory = useCallback((cat: FundingArbCategory) => {
    setDraft(prev => {
      if (!prev) return prev;
      const exists = prev.oppCategories.includes(cat);
      const next = exists ? prev.oppCategories.filter(c => c !== cat) : [...prev.oppCategories, cat];
      return { ...prev, oppCategories: next };
    });
  }, []);

  const toggleVenue = useCallback((venue: FundingArbVenueId) => {
    setDraft(prev => {
      if (!prev) return prev;
      const exists = prev.oppVenues.includes(venue);
      const next = exists ? prev.oppVenues.filter(v => v !== venue) : [...prev.oppVenues, venue];
      return { ...prev, oppVenues: next };
    });
  }, []);

  const handleSave = useCallback(async () => {
    if (!draft || !data || saving) return;
    const parsed = parseAlertConfigDraft(draft);
    if (!parsed.ok) {
      setFeedback({ tone: 'error', text: parsed.error });
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const updated = await api<FundingArbAlertsView>(FUNDING_ARB_ALERTS_CONFIG_PATH, {
        body: { expectedRevision: baseRevision, config: parsed.config },
        timeoutMs: 12_000,
      });
      alertsRes.commit(updated);
      setDraft(draftFromAlertConfig(updated.config));
      setBaseRevision(updated.revision);
      setFeedback({ tone: 'success', text: `告警配置已保存（修订号 #${updated.revision}）` });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.code === 'stale_revision') {
        setFeedback({ tone: 'warning', text: '告警配置已被其他页面修改，请先载入最新配置后再保存。', conflict: true });
      } else {
        setFeedback({ tone: 'error', text: error instanceof Error ? error.message : '保存告警配置失败' });
      }
    } finally {
      setSaving(false);
    }
  }, [draft, data, saving, baseRevision, alertsRes]);

  const handleTest = useCallback(async () => {
    if (testing) return;
    setTesting(true);
    setFeedback(null);
    try {
      const res = await api<{ ok: true; robot: string; sentAt: number }>(FUNDING_ARB_ALERTS_TEST_PATH, {
        body: {},
        timeoutMs: 15_000,
      });
      setFeedback({ tone: 'success', text: `测试卡片已发送至 ${res.robot}（${fmtDateTime(res.sentAt)}）` });
    } catch (error) {
      setFeedback({ tone: 'error', text: error instanceof Error ? error.message : '发送测试卡片失败' });
    } finally {
      setTesting(false);
    }
  }, [testing]);

  if (!data && alertsRes.status === 'loading') {
    return <section className="panel"><StatePanel kind="loading" title="正在读取飞书告警配置…" /></section>;
  }
  if (!data) {
    return (
      <section className="panel">
        <StatePanel kind="error" title="无法读取飞书告警配置" detail={alertsRes.error?.message ?? '请稍后重试'}>
          <button type="button" className="button secondary" onClick={() => void alertsRes.refresh()}>重试</button>
        </StatePanel>
      </section>
    );
  }

  const form = draft ?? draftFromAlertConfig(data.config);
  const storageBlocked = !data.storageAvailable;

  return (
    <section className="panel" aria-label="飞书监控与告警设置">
      <div className="panel-heading">
        <h2>
          <BellRing size={15} aria-hidden="true" />
          飞书监控与告警（Card 2.0）
          <span className={`funding-arb-badge ${form.enabled ? 'ok' : ''}`}>
            {form.enabled ? '已开启' : '已关闭'}
          </span>
          <span className="muted">修订 #{data.revision}</span>
        </h2>
        <div className="funding-arb-actions">
          <button
            type="button"
            className="button secondary"
            disabled={testing || !data.robotAvailable}
            onClick={() => void handleTest()}
          >
            <Send size={14} aria-hidden="true" />
            {testing ? '发送中…' : '发送测试卡片'}
          </button>
          {onClose ? (
            <button type="button" className="button secondary" onClick={onClose}>收起</button>
          ) : null}
        </div>
      </div>

      <div className="funding-arb-alerts-body">
        {!data.robotAvailable ? (
          <Callout tone="warning">
            当前服务未配置行情监控飞书机器人（monitorRobot），触发的告警仅记录到下方历史表，不会实际推送到飞书。
          </Callout>
        ) : (
          <Callout tone="info">
            推送通道：{data.robotName ?? 'monitorRobot'}（独立飞书卡片 2.0；过期、缺腿与美股休市期间均不触发且不重武装）。
          </Callout>
        )}

        {storageBlocked ? (
          <Callout tone="error">
            本地告警存储不可用（{data.storageError ?? 'SQLite 异常'}），当前处于只读降级模式，暂不支持保存修改。
          </Callout>
        ) : null}

        {feedback ? (
          <Callout
            tone={feedback.tone}
            action={feedback.conflict ? { label: '载入最新配置', onClick: () => void reloadLatest() } : undefined}
          >
            {feedback.text}
          </Callout>
        ) : null}

        <div className="funding-arb-alerts-section">
          <label className="funding-arb-check-label">
            <input
              type="checkbox"
              checked={form.enabled}
              disabled={storageBlocked}
              onChange={e => setDraft({ ...form, enabled: e.target.checked })}
            />
            <strong>启用跨所资金费套利飞书告警总开关</strong>
          </label>
        </div>

        <div className="funding-arb-alerts-section">
          <h3>全市场新稳定机会发现</h3>
          <label className="funding-arb-check-label">
            <input
              type="checkbox"
              checked={form.oppEnabled}
              disabled={storageBlocked}
              onChange={e => setDraft({ ...form, oppEnabled: e.target.checked })}
            />
            发现符合阈值与稳定度的新机会时推送（回落至阈值 80% 以下重武装，单轮上限 3 张卡）
          </label>

          <div className="funding-arb-form-grid">
            <div className="funding-arb-form-item">
              <label htmlFor="fa-opp-window">稳定性窗口</label>
              <select
                id="fa-opp-window"
                className="funding-arb-select"
                value={form.oppWindow}
                disabled={storageBlocked}
                onChange={e => setDraft({ ...form, oppWindow: e.target.value as FundingArbWindow })}
              >
                <option value="24h">近 24 小时</option>
                <option value="3d">近 3 天</option>
                <option value="7d">近 7 天</option>
              </select>
            </div>

            <div className="funding-arb-form-item">
              <label htmlFor="fa-opp-grade">最低稳定度</label>
              <select
                id="fa-opp-grade"
                className="funding-arb-select"
                value={form.oppMinGrade}
                disabled={storageBlocked}
                onChange={e => setDraft({ ...form, oppMinGrade: e.target.value as FundingArbOppMinGrade })}
              >
                <option value="high">仅高稳定</option>
                <option value="medium_plus">中 + 高稳定</option>
              </select>
            </div>

            <div className="funding-arb-form-item">
              <label htmlFor="fa-opp-min-gap">最低净年化 (%)</label>
              <input
                id="fa-opp-min-gap"
                type="number"
                step="1"
                className="funding-arb-input"
                value={form.oppMinGapAnnPct}
                disabled={storageBlocked}
                onChange={e => setDraft({ ...form, oppMinGapAnnPct: e.target.value })}
              />
              <small>范围 5–500%</small>
            </div>

            <div className="funding-arb-form-item">
              <label htmlFor="fa-opp-payback">最大回本天数（留空不限）</label>
              <input
                id="fa-opp-payback"
                type="number"
                step="0.1"
                className="funding-arb-input"
                value={form.oppMaxPaybackDays}
                disabled={storageBlocked}
                onChange={e => setDraft({ ...form, oppMaxPaybackDays: e.target.value })}
              />
              <small>范围 0.1–60 天，仅对成本完整组合生效；另须按单腿 1000 U、持有 72 小时测算扣费净收益为正</small>
            </div>

            <div className="funding-arb-form-item">
              <label htmlFor="fa-opp-cooldown">同组合冷却（分钟）</label>
              <input
                id="fa-opp-cooldown"
                type="number"
                step="5"
                className="funding-arb-input"
                value={form.oppCooldownMinutes}
                disabled={storageBlocked}
                onChange={e => setDraft({ ...form, oppCooldownMinutes: e.target.value })}
              />
              <small>范围 10–1440 分钟</small>
            </div>

            <div className="funding-arb-form-item">
              <label>监控资产分类</label>
              <div className="funding-arb-actions">
                <label className="funding-arb-check-label">
                  <input
                    type="checkbox"
                    checked={form.oppCategories.includes('crypto')}
                    disabled={storageBlocked}
                    onChange={() => toggleCategory('crypto')}
                  />
                  加密永续
                </label>
                <label className="funding-arb-check-label">
                  <input
                    type="checkbox"
                    checked={form.oppCategories.includes('equity')}
                    disabled={storageBlocked}
                    onChange={() => toggleCategory('equity')}
                  />
                  美股 / ETF 永续
                </label>
              </div>
            </div>
          </div>

          <div className="funding-arb-form-item">
            <label>
              限定场所白名单（当前：{form.oppVenues.length === 0 ? '全部 12 家场所' : `已选 ${form.oppVenues.length} 家，双腿均须在内`}）
            </label>
            <div className="funding-arb-venue-pills">
              <button
                type="button"
                className="funding-arb-venue-pill"
                aria-pressed={form.oppVenues.length === 0}
                disabled={storageBlocked}
                onClick={() => setDraft({ ...form, oppVenues: [] })}
              >
                全部场所
              </button>
              {FUNDING_ARB_VENUES.map(v => (
                <button
                  key={v.id}
                  type="button"
                  className="funding-arb-venue-pill"
                  aria-pressed={form.oppVenues.includes(v.id)}
                  disabled={storageBlocked}
                  onClick={() => toggleVenue(v.id)}
                >
                  {v.name}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="funding-arb-alerts-section">
          <h3>自选组合（Watchlist）专项提醒</h3>
          <div className="funding-arb-form-grid">
            <div className="funding-arb-form-item">
              <label className="funding-arb-check-label">
                <input
                  type="checkbox"
                  checked={form.watchGapNarrowEnabled}
                  disabled={storageBlocked}
                  onChange={e => setDraft({ ...form, watchGapNarrowEnabled: e.target.checked })}
                />
                费差收窄提醒
              </label>
              <input
                aria-label="默认费差收窄阈值 (%)"
                type="number"
                step="1"
                className="funding-arb-input"
                value={form.watchGapNarrowPct}
                disabled={storageBlocked}
                onChange={e => setDraft({ ...form, watchGapNarrowPct: e.target.value })}
              />
              <small>默认净年化低于此值并持续 3 分钟后触发（单条自选可单独覆盖），每 5 秒评估</small>
            </div>

            <div className="funding-arb-form-item">
              <label className="funding-arb-check-label">
                <input
                  type="checkbox"
                  checked={form.watchFlipEnabled}
                  disabled={storageBlocked}
                  onChange={e => setDraft({ ...form, watchFlipEnabled: e.target.checked })}
                />
                方向反转紧急告警
              </label>
              <small>净年化 ≤ -2% 持续 3 分钟确认倒挂后推送，恢复至 ≥ +2% 重武装</small>
            </div>

            <div className="funding-arb-form-item">
              <label className="funding-arb-check-label">
                <input
                  type="checkbox"
                  checked={form.watchSpreadEnabled}
                  disabled={storageBlocked}
                  onChange={e => setDraft({ ...form, watchSpreadEnabled: e.target.checked })}
                />
                开/平仓盘口价差达标提醒
              </label>
              <small>按每条自选设置的开仓/平仓目标 bp 触发（5 bp 迟滞重武装）</small>
            </div>

            <div className="funding-arb-form-item">
              <label className="funding-arb-check-label">
                <input
                  type="checkbox"
                  checked={form.watchBetterLegEnabled}
                  disabled={storageBlocked}
                  onChange={e => setDraft({ ...form, watchBetterLegEnabled: e.target.checked })}
                />
                同币种更优腿可切换提醒
              </label>
              <input
                aria-label="更优腿最低提升 (%)"
                type="number"
                step="1"
                className="funding-arb-input"
                value={form.watchBetterLegDeltaPct}
                disabled={storageBlocked}
                onChange={e => setDraft({ ...form, watchBetterLegDeltaPct: e.target.value })}
              />
              <small>最低净年化提升（5–300%）</small>
            </div>

            <div className="funding-arb-form-item">
              <label htmlFor="fa-better-payback">更优腿切换回本上限（天）</label>
              <input
                id="fa-better-payback"
                type="number"
                step="0.1"
                className="funding-arb-input"
                value={form.watchBetterLegMaxPaybackDays}
                disabled={storageBlocked}
                onChange={e => setDraft({ ...form, watchBetterLegMaxPaybackDays: e.target.value })}
              />
              <small>范围 0.1–30 天</small>
            </div>

            <div className="funding-arb-form-item">
              <label htmlFor="fa-better-cooldown">更优腿提醒冷却（分钟）</label>
              <input
                id="fa-better-cooldown"
                type="number"
                step="15"
                className="funding-arb-input"
                value={form.watchBetterLegCooldownMinutes}
                disabled={storageBlocked}
                onChange={e => setDraft({ ...form, watchBetterLegCooldownMinutes: e.target.value })}
              />
              <small>范围 15–1440 分钟</small>
            </div>

            <div className="funding-arb-form-item">
              <label htmlFor="fa-watch-cooldown">自选常规提醒冷却（分钟）</label>
              <input
                id="fa-watch-cooldown"
                type="number"
                step="5"
                className="funding-arb-input"
                value={form.watchCooldownMinutes}
                disabled={storageBlocked}
                onChange={e => setDraft({ ...form, watchCooldownMinutes: e.target.value })}
              />
              <small>范围 5–1440 分钟</small>
            </div>
          </div>
        </div>

        <div className="funding-arb-actions">
          <button
            type="button"
            className="button primary"
            disabled={storageBlocked || saving || !dirty}
            onClick={() => void handleSave()}
          >
            <Save size={14} aria-hidden="true" />
            {saving ? '保存中…' : '保存告警配置'}
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={!dirty || saving}
            onClick={resetDraft}
          >
            撤销修改
          </button>
          <button
            type="button"
            className="button secondary"
            onClick={() => void reloadLatest()}
          >
            <RefreshCw size={14} aria-hidden="true" />
            刷新记录
          </button>
        </div>

        <div>
          <h3>最近告警记录（最多保留 100 条）</h3>
          {data.history.length === 0 ? (
            <TableEmpty>暂无跨所资金费告警记录。</TableEmpty>
          ) : (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>规则</th>
                    <th>标的与组合</th>
                    <th>级别</th>
                    <th>详情</th>
                    <th>投递</th>
                  </tr>
                </thead>
                <tbody>
                  {data.history.map(item => (
                    <tr key={item.id}>
                      <td className="num">{fmtDateTime(item.at)}</td>
                      <td>{alertKindLabel(item.kind)}</td>
                      <td>
                        <strong>{item.symbol}</strong>{' '}
                        <span className="muted">
                          多 {venueLabel(item.longVenue)} / 空 {venueLabel(item.shortVenue)}
                        </span>
                      </td>
                      <td>
                        <span className={`funding-arb-badge ${alertSeverityTone(item.severity)}`}>
                          {item.severity}
                        </span>
                      </td>
                      <td>{item.message}</td>
                      <td>{alertDeliveredLabel(item.delivered)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
