import { useRef, useState } from 'react';
import './feishu-alerts.css';
import { api, ApiError } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { Callout, StatePanel } from '../StateViews.tsx';
import { stamp } from '../labels.ts';
import { useLiveResource } from '../use-live-resource.ts';
import {
  FEISHU_ALERTS_ACK_PATH,
  FEISHU_ALERTS_CONSOLE_PATH,
  FEISHU_ALERTS_FALLBACK_PATH,
  FEISHU_ALERTS_FALLBACK_REMOVE_PATH,
  FEISHU_ALERTS_FALLBACK_TEST_PATH,
  FEISHU_ALERTS_PATH,
  FEISHU_ALERTS_POLICY_PATH,
  FEISHU_ALERTS_REFRESH_MS,
  HISTORY_STATUS_LABEL,
  SEVERITY_LABEL,
  ackAllBody,
  ackAllConfirm,
  ackSingleBody,
  groupSummary,
  mutedCount,
  parseFallbackTriggerDraft,
  parsePolicyDraft,
  parseTelegramDraft,
  parseWebhookDraft,
  policyDraftFromConfig,
  quietPresetBody,
  switchBody,
  switchConfirm,
  type AlertCategoryView,
  type AlertConsoleView,
  type AlertFallbackView,
  type AlertGroupView,
  type AlertPolicyView,
  type AlertSettingsView,
  type FallbackTriggerDraft,
  type PolicyDraft,
} from './feishu-alerts-form.ts';

// 飞书告警与值班治理页（docs/feishu-alerts.md）：
// - 按模块分组开关（含全部近期新模块）
// - 待确认（Ack）告警列表与最近历史
// - 维护静默窗、风暴折叠与重启合并策略
// - 备用告警通道（Telegram Bot / 白名单 HTTPS Webhook，脱敏展示绝不回显密钥）

type Flash = { tone: 'ok' | 'err'; text: string } | null;
const errText = (failure: unknown): string => failure instanceof Error ? failure.message : String(failure);
const jumpToSection = (id: string) => {
  document.getElementById(id)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
};

export function FeishuAlertsPage({ onExpired }: { onExpired: () => void }) {
  const dialog = useDialogGuard();
  const { data, status, error, commit, refresh } = useLiveResource<AlertSettingsView>(FEISHU_ALERTS_PATH, {
    intervalMs: FEISHU_ALERTS_REFRESH_MS,
    onExpired,
  });
  const consoleRes = useLiveResource<AlertConsoleView>(FEISHU_ALERTS_CONSOLE_PATH, {
    intervalMs: FEISHU_ALERTS_REFRESH_MS,
    onExpired,
  });

  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  const [message, setMessage] = useState<Flash>(null);

  // 待确认告警备注
  const [ackNote, setAckNote] = useState('');

  // 策略表单草稿（不随轮询覆盖正在编辑的输入）
  const [policyDraft, setPolicyDraft] = useState<PolicyDraft | null>(null);
  const [policyMsg, setPolicyMsg] = useState<Flash>(null);

  // 备用通道表单草稿（保存后立即清空所有密钥输入）
  const [triggerDraft, setTriggerDraft] = useState<FallbackTriggerDraft | null>(null);
  const [tgEnabled, setTgEnabled] = useState<boolean | null>(null);
  const [tgToken, setTgToken] = useState('');
  const [tgChatId, setTgChatId] = useState('');
  const [whEnabled, setWhEnabled] = useState<boolean | null>(null);
  const [whUrl, setWhUrl] = useState('');
  const [whSecret, setWhSecret] = useState('');
  const [whClearSecret, setWhClearSecret] = useState(false);
  const [fallbackMsg, setFallbackMsg] = useState<Flash>(null);

  const runAction = async (key: string, work: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = key;
    setBusy(key);
    try {
      await work();
    } finally {
      busyRef.current = null;
      if (dialog.isAlive()) setBusy(null);
    }
  };

  const changeSwitch = async (group: AlertGroupView, item: AlertCategoryView, enabled: boolean) => {
    if (busyRef.current) return;
    const question = switchConfirm(group, item, enabled);
    if (question && !await dialog.confirm(question, { title: '关闭飞书通知', confirmLabel: '关闭通知', tone: 'danger' })) return;
    if (!dialog.isAlive() || busyRef.current) return;
    setMessage(null);
    await runAction(`switch:${item.id}`, async () => {
      try {
        commit(await api<AlertSettingsView>(FEISHU_ALERTS_PATH, { body: switchBody(item, enabled) }));
        if (dialog.isAlive()) setMessage({ tone: 'ok', text: `已${enabled ? '开启' : '关闭'}「${group.name} · ${item.name}」的飞书通知` });
      } catch (failure) {
        if (dialog.isAlive()) setMessage({ tone: 'err', text: errText(failure) });
        void refresh();
      }
    });
  };

  const savePolicyPayload = async (actionKey: string, body: Record<string, unknown>, okText: string, clearDraft: boolean) => {
    setPolicyMsg(null);
    await runAction(actionKey, async () => {
      try {
        const nextPolicy = await api<AlertPolicyView>(FEISHU_ALERTS_POLICY_PATH, { body });
        if (consoleRes.data) {
          consoleRes.commit({ ...consoleRes.data, policy: nextPolicy });
        }
        if (dialog.isAlive()) {
          if (clearDraft) setPolicyDraft(null);
          setPolicyMsg({ tone: 'ok', text: okText });
        }
      } catch (failure) {
        if (dialog.isAlive()) setPolicyMsg({ tone: 'err', text: errText(failure) });
        void consoleRes.refresh();
      }
    });
  };

  const handleSavePolicy = async () => {
    const consoleData = consoleRes.data;
    if (!consoleData) return;
    const draft = policyDraft ?? policyDraftFromConfig(consoleData.policy.config);
    const parsed = parsePolicyDraft(draft);
    if (!parsed.ok) {
      setPolicyMsg({ tone: 'err', text: parsed.error });
      return;
    }
    await savePolicyPayload('policy:save', parsed.body, '已保存维护静默、风暴折叠与重启合并策略', true);
  };

  const handleQuietPreset = async (minutes: number) => {
    const reason = policyDraft?.quietReason ?? consoleRes.data?.policy.config.quietReason;
    const okText = minutes === 0
      ? '已立即解除临时维护静默窗'
      : `已开启临时维护静默 ${minutes >= 60 ? `${minutes / 60} 小时` : `${minutes} 分钟`}`;
    await savePolicyPayload(`policy:quiet:${minutes}`, quietPresetBody(minutes, reason), okText, false);
  };

  const handleAck = async (mode: 'single' | 'all', id?: number) => {
    const consoleData = consoleRes.data;
    if (!consoleData || busyRef.current) return;
    if (mode === 'all') {
      const ok = await dialog.confirm(ackAllConfirm(consoleData.unackedCounts), {
        title: '确认全部待处理告警',
        confirmLabel: '全部确认',
        tone: 'danger',
      });
      if (!ok || !dialog.isAlive() || busyRef.current) return;
    }
    setMessage(null);
    await runAction(mode === 'all' ? 'ack:all' : `ack:${id}`, async () => {
      try {
        const res = await api<{ acked: number; unacked: AlertConsoleView['unacked']; unackedCounts: AlertConsoleView['unackedCounts'] }>(
          FEISHU_ALERTS_ACK_PATH,
          { body: mode === 'all' ? ackAllBody(ackNote) : ackSingleBody(id!, ackNote) },
        );
        if (consoleRes.data) {
          consoleRes.commit({ ...consoleRes.data, unacked: res.unacked, unackedCounts: res.unackedCounts });
        }
        if (dialog.isAlive()) {
          setAckNote('');
          setMessage({ tone: 'ok', text: res.acked > 0 ? `已确认 ${res.acked} 条告警` : '所选告警已处于确认状态' });
        }
        void consoleRes.refresh();
      } catch (failure) {
        if (dialog.isAlive()) setMessage({ tone: 'err', text: errText(failure) });
      }
    });
  };

  const commitFallback = (next: AlertFallbackView) => {
    if (consoleRes.data) {
      consoleRes.commit({ ...consoleRes.data, fallback: next });
    }
  };

  const handleSaveFallbackTrigger = async () => {
    const fb = consoleRes.data?.fallback;
    if (!fb) return;
    const draft = triggerDraft ?? {
      triggerOnP0: fb.triggerOnP0,
      triggerOnPrimaryFailure: fb.triggerOnPrimaryFailure,
      failureThreshold: String(fb.failureThreshold),
    };
    const parsed = parseFallbackTriggerDraft(draft);
    if (!parsed.ok) {
      setFallbackMsg({ tone: 'err', text: parsed.error });
      return;
    }
    setFallbackMsg(null);
    await runAction('fallback:trigger', async () => {
      try {
        commitFallback(await api<AlertFallbackView>(FEISHU_ALERTS_FALLBACK_PATH, { body: parsed.body }));
        if (dialog.isAlive()) {
          setTriggerDraft(null);
          setFallbackMsg({ tone: 'ok', text: '已保存备用通道触发策略' });
        }
      } catch (failure) {
        if (dialog.isAlive()) setFallbackMsg({ tone: 'err', text: errText(failure) });
      }
    });
  };

  const handleSaveTelegram = async () => {
    const fb = consoleRes.data?.fallback;
    if (!fb) return;
    const enabled = tgEnabled ?? (fb.telegram.configured ? fb.telegram.enabled : true);
    const parsed = parseTelegramDraft({
      enabled,
      botToken: tgToken,
      chatId: tgChatId,
      configured: fb.telegram.configured,
    });
    if (!parsed.ok) {
      setFallbackMsg({ tone: 'err', text: parsed.error });
      return;
    }
    setFallbackMsg(null);
    await runAction('fallback:tg-save', async () => {
      try {
        commitFallback(await api<AlertFallbackView>(FEISHU_ALERTS_FALLBACK_PATH, { body: parsed.body }));
        if (dialog.isAlive()) {
          setTgToken('');
          setTgChatId('');
          setTgEnabled(null);
          setFallbackMsg({ tone: 'ok', text: '已保存 Telegram 备用通道（凭据仅存 0600 私有文件，页面已清空输入）' });
        }
      } catch (failure) {
        if (dialog.isAlive()) setFallbackMsg({ tone: 'err', text: errText(failure) });
      }
    });
  };

  const handleSaveWebhook = async () => {
    const fb = consoleRes.data?.fallback;
    if (!fb) return;
    const enabled = whEnabled ?? (fb.webhook.configured ? fb.webhook.enabled : true);
    const parsed = parseWebhookDraft({
      enabled,
      url: whUrl,
      secret: whSecret,
      clearSecret: whClearSecret,
      configured: fb.webhook.configured,
      allowedHosts: fb.allowedWebhookHosts,
    });
    if (!parsed.ok) {
      setFallbackMsg({ tone: 'err', text: parsed.error });
      return;
    }
    setFallbackMsg(null);
    await runAction('fallback:wh-save', async () => {
      try {
        commitFallback(await api<AlertFallbackView>(FEISHU_ALERTS_FALLBACK_PATH, { body: parsed.body }));
        if (dialog.isAlive()) {
          setWhUrl('');
          setWhSecret('');
          setWhClearSecret(false);
          setWhEnabled(null);
          setFallbackMsg({ tone: 'ok', text: '已保存 HTTPS Webhook 备用通道（页面已清空敏感输入）' });
        }
      } catch (failure) {
        if (dialog.isAlive()) setFallbackMsg({ tone: 'err', text: errText(failure) });
      }
    });
  };

  const handleTestFallback = async (channel: 'telegram' | 'webhook') => {
    setFallbackMsg(null);
    await runAction(`fallback:test:${channel}`, async () => {
      try {
        const res = await api<{ ok: true; channel: string; at: number; fallback: AlertFallbackView }>(
          FEISHU_ALERTS_FALLBACK_TEST_PATH,
          { body: { channel } },
        );
        commitFallback(res.fallback);
        if (dialog.isAlive()) {
          setFallbackMsg({ tone: 'ok', text: `${channel === 'telegram' ? 'Telegram' : 'HTTPS Webhook'} 测试消息发送成功` });
        }
      } catch (failure) {
        if (dialog.isAlive()) setFallbackMsg({ tone: 'err', text: errText(failure) });
        void consoleRes.refresh();
      }
    });
  };

  const handleRemoveFallback = async (channel: 'telegram' | 'webhook' | 'all') => {
    if (busyRef.current) return;
    const label = channel === 'telegram' ? 'Telegram 备用通道' : channel === 'webhook' ? 'HTTPS Webhook 备用通道' : '全部备用告警通道';
    const ok = await dialog.confirm(`确认移除${label}？对应凭据将从磁盘立即清除。`, {
      title: '移除备用通道',
      confirmLabel: '确认移除',
      tone: 'danger',
    });
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    setFallbackMsg(null);
    await runAction(`fallback:remove:${channel}`, async () => {
      try {
        commitFallback(await api<AlertFallbackView>(FEISHU_ALERTS_FALLBACK_REMOVE_PATH, { body: { channel } }));
        if (dialog.isAlive()) {
          if (channel !== 'webhook') { setTgToken(''); setTgChatId(''); setTgEnabled(null); }
          if (channel !== 'telegram') { setWhUrl(''); setWhSecret(''); setWhClearSecret(false); setWhEnabled(null); }
          setFallbackMsg({ tone: 'ok', text: `已移除${label}` });
        }
      } catch (failure) {
        if (dialog.isAlive()) setFallbackMsg({ tone: 'err', text: errText(failure) });
      }
    });
  };

  if (!data) {
    return status === 'error' || status === 'offline'
      ? <StatePanel kind="error" title="读取飞书告警设置失败" detail={error?.message ?? '网络离线'} />
      : <StatePanel kind="loading" title="加载中…" />;
  }

  const stale = status === 'error' || status === 'offline';
  const consoleMissing = consoleRes.error instanceof ApiError && consoleRes.error.status === 404;
  const consoleStale = !consoleMissing && (consoleRes.status === 'error' || consoleRes.status === 'offline');
  const writeBlocked = busy !== null || stale || consoleStale;
  const consoleData = consoleRes.data;
  const { muted, critical } = mutedCount(data);

  const policy = consoleData?.policy;
  const currentPolicyDraft = policy ? (policyDraft ?? policyDraftFromConfig(policy.config)) : null;
  const fallback = consoleData?.fallback;
  const currentTriggerDraft = fallback ? (triggerDraft ?? {
    triggerOnP0: fallback.triggerOnP0,
    triggerOnPrimaryFailure: fallback.triggerOnPrimaryFailure,
    failureThreshold: String(fallback.failureThreshold),
  }) : null;
  const currentTgEnabled = fallback ? (tgEnabled ?? (fallback.telegram.configured ? fallback.telegram.enabled : true)) : true;
  const currentWhEnabled = fallback ? (whEnabled ?? (fallback.webhook.configured ? fallback.webhook.enabled : true)) : true;

  return <div className="feature-stack" data-feishu-alerts>
    <header className="wb-heading"><div>
      <h1>飞书告警与值班治理</h1>
      <p>统一管理各模块飞书告警开关、维护静默窗、风暴折叠与重启合并、P0/P1 告警确认（Ack）闭环以及备用告警通道。</p>
    </div></header>

    <nav className="tp-jump-bar" aria-label="告警分区快速跳转" data-feishu-jump>
      <span className="tp-jump-label">快速跳转</span>
      {!consoleMissing && consoleData ? <>
        <button type="button" className="tp-jump-chip" onClick={() => jumpToSection('feishu-unacked')}>
          待确认告警
          {consoleData.unackedCounts.total > 0 ? <span className="tp-jump-badge">{consoleData.unackedCounts.total}</span> : null}
        </button>
        {policy ? <button type="button" className="tp-jump-chip" onClick={() => jumpToSection('feishu-policy')}>静默与折叠策略</button> : null}
        {fallback ? <button type="button" className="tp-jump-chip" onClick={() => jumpToSection('feishu-fallback')}>备用通道</button> : null}
      </> : null}
      {data.groups.map(group => (
        <button key={group.id} type="button" className="tp-jump-chip" onClick={() => jumpToSection(`feishu-group-${group.id}`)}>
          {group.name}
        </button>
      ))}
    </nav>

    {!data.robot ? <Callout tone="warning">未配置飞书主机器人（密钥文件没有 feishu），主通道告警只写入日志；如已启用备用通道，P0 或故障告警仍可经备用通道兜底送达。</Callout> : null}
    {!data.available ? <Callout tone="error" role="alert">{data.error ?? '飞书告警设置不可用'}</Callout> : null}
    {stale ? <Callout tone="warning">刷新失败：{error?.message ?? '网络离线'}（显示的是上次结果，写操作暂不可用）</Callout> : null}
    {consoleStale ? <Callout tone="warning"><span data-feishu-console-stale>值班控制台刷新失败：{consoleRes.error?.message ?? '网络离线'}（显示的是上次结果，策略、确认与备用通道写操作暂不可用）</span></Callout> : null}
    {policy?.quiet.active ? <Callout tone="warning" role="status">
      <div className="alert-callout-row">
        <span>
          维护静默窗生效中（{policy.quiet.mode === 'temporary' ? '临时静默' : '每日免打扰'}，预计截至 {policy.quiet.until ? stamp(policy.quiet.until) : '手动解除'}；{policy.quiet.allowP0 ? 'P0 紧急告警照常穿透' : '全部级别已静默，仍记日志与待确认列表'}）
          {policy.quiet.reason ? ` · 原因：${policy.quiet.reason}` : ''}
        </span>
        {policy.quiet.mode === 'temporary' ? (
          <button type="button" className="button secondary" disabled={writeBlocked} onClick={() => void handleQuietPreset(0)}>立即结束静默</button>
        ) : null}
      </div>
    </Callout> : null}
    {policy?.primaryHealth.rateLimited ? <Callout tone="error" role="alert">
      飞书主通道当前处于限流退避期（至 {policy.primaryHealth.rateLimitedUntil ? stamp(policy.primaryHealth.rateLimitedUntil) : '稍后'}，连续失败 {policy.primaryHealth.consecutiveFailures} 次）；若已配置备用通道将自动兜底。
    </Callout> : null}
    {consoleData && consoleData.unackedCounts.total > 0 ? <Callout tone={consoleData.unackedCounts.p0 > 0 ? 'error' : 'warning'} role="status">
      当前有 {consoleData.unackedCounts.total} 条待确认告警（P0 紧急 {consoleData.unackedCounts.p0} 条 · P1 重要 {consoleData.unackedCounts.p1} 条），请及时核对并确认（Ack）。
    </Callout> : null}
    {muted ? <Callout tone={critical ? 'warning' : 'info'} role="status">当前关闭了 {muted} 类通知{critical ? `，其中 ${critical} 类属于资金与安全相关告警` : ''}。</Callout> : null}
    {message ? <Callout tone={message.tone === 'ok' ? 'success' : 'error'} role={message.tone === 'ok' ? 'status' : 'alert'}><span data-feishu-alert-message>{message.text}</span></Callout> : null}

    {!consoleMissing && consoleData ? <>
      {/* 1. 待确认告警与 Ack 闭环 */}
      <section className="panel" id="feishu-unacked" aria-label="待确认告警" data-feishu-unacked>
        <div className="section-head">
          <h2>待确认告警（Ack）</h2>
          <span className="small-note">
            {consoleData.unackedCounts.total > 0
              ? `未确认 ${consoleData.unackedCounts.total} 条（P0 ${consoleData.unackedCounts.p0} · P1 ${consoleData.unackedCounts.p1}）`
              : '全部 P0/P1 告警均已确认'}
          </span>
        </div>
        <div className="panel-body">
          <div className="alert-ack-bar">
            <label className="alert-ack-note-label" htmlFor="feishu-ack-note">
              <span>确认备注（可选）</span>
              <input
                id="feishu-ack-note"
                data-slot="input"
                type="text"
                maxLength={120}
                placeholder="例：已人工核对仓位与对冲状态"
                value={ackNote}
                disabled={writeBlocked}
                onChange={event => setAckNote(event.target.value)}
              />
            </label>
            <button
              type="button"
              className="button secondary"
              data-feishu-ack-all
              disabled={writeBlocked || consoleData.unackedCounts.total === 0}
              title={consoleData.unackedCounts.total === 0 ? '当前没有待确认告警' : undefined}
              onClick={() => void handleAck('all')}
            >
              全部确认
            </button>
          </div>
          {consoleData.unacked.length === 0 ? (
            <p className="muted">当前没有未确认的 P0 / P1 告警。</p>
          ) : (
            <div className="table-wrap">
              <table className="data feishu-unacked-table">
                <thead>
                  <tr>
                    <th>级别</th>
                    <th className="num alert-stamp">时间</th>
                    <th>告警内容</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {consoleData.unacked.map(item => (
                    <tr key={item.id} data-unacked-id={item.id}>
                      <td>
                        <span className={`alert-sev alert-sev-${item.severity.toLowerCase()}`}>{SEVERITY_LABEL[item.severity]}</span>
                      </td>
                      <td className="num alert-stamp">{stamp(item.createdAt)}</td>
                      <td className="alert-name">
                        <strong>{item.title}</strong>
                        <small className="alert-detail">{item.text}</small>
                        <div className="alert-meta-row">
                          <span className="alert-tag">{HISTORY_STATUS_LABEL[item.status]}</span>
                          {item.foldedCount > 1 ? <span className="alert-tag alert-tag-warn">折叠 {item.foldedCount} 次</span> : null}
                          {item.fallbackDelivered ? <span className="alert-tag alert-tag-ok">备用通道已送达</span> : null}
                        </div>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="button primary"
                          data-ack-btn={item.id}
                          disabled={writeBlocked}
                          onClick={() => void handleAck('single', item.id)}
                        >
                          确认
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {consoleData.recentHistory.length > 0 ? (
            <details className="alert-history-details">
              <summary>最近告警历史（共 {consoleData.recentHistory.length} 条，含已确认 / 静默 / 风暴折叠 / 重启合并）</summary>
              <div className="table-wrap">
                <table className="data feishu-unacked-table">
                  <thead>
                    <tr>
                      <th>级别</th>
                      <th className="num alert-stamp">时间</th>
                      <th>内容与状态</th>
                      <th>确认状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {consoleData.recentHistory.map(item => (
                      <tr key={item.id}>
                        <td><span className={`alert-sev alert-sev-${item.severity.toLowerCase()}`}>{item.severity}</span></td>
                        <td className="num alert-stamp">{stamp(item.createdAt)}</td>
                        <td className="alert-name">
                          <span>{item.text}</span>
                          <div className="alert-meta-row">
                            <span className="alert-tag">{HISTORY_STATUS_LABEL[item.status]}</span>
                            {item.fallbackDelivered ? <span className="alert-tag alert-tag-ok">备用已送</span> : null}
                          </div>
                        </td>
                        <td className="alert-ack-col">
                          {item.ackedAt ? <span className="ok">已确认{item.ackNote ? `（${item.ackNote}）` : ''}</span> : item.ackRequired ? <span className="err">待确认</span> : <span className="muted">无需确认</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          ) : null}
        </div>
      </section>

      {/* 2. 维护静默窗、风暴折叠与重启合并 */}
      {policy && currentPolicyDraft ? (
        <section className="panel" id="feishu-policy" aria-label="维护静默与折叠策略" data-feishu-policy>
          <div className="section-head">
            <h2>维护静默窗、风暴折叠与重启合并</h2>
            <span className="small-note">
              本次运行已折叠风暴 {policy.stats.stormFoldedTotal} 条 · 重启合并 {policy.stats.restartCoalescedTotal} 条 · 静默拦截 {policy.stats.quietMutedTotal} 条
            </span>
          </div>
          <div className="panel-body">
            {!policy.available ? <Callout tone="error" role="alert">{policy.error ?? '告警策略库不可用'}</Callout> : null}
            <div className="alert-preset-bar">
              <span className="muted">临时维护静默：</span>
              <button type="button" className="button secondary" data-quiet-preset="30" disabled={writeBlocked || !policy.available} onClick={() => void handleQuietPreset(30)}>静默 30 分钟</button>
              <button type="button" className="button secondary" data-quiet-preset="120" disabled={writeBlocked || !policy.available} onClick={() => void handleQuietPreset(120)}>静默 2 小时</button>
              <button type="button" className="button secondary" data-quiet-preset="480" disabled={writeBlocked || !policy.available} onClick={() => void handleQuietPreset(480)}>静默 8 小时</button>
              <button type="button" className="button secondary" data-quiet-preset="0" disabled={writeBlocked || !policy.available || !policy.config.quietUntil} onClick={() => void handleQuietPreset(0)}>解除临时静默</button>
            </div>
            <form className="form-stack" onSubmit={event => { event.preventDefault(); void handleSavePolicy(); }}>
              <div className="alert-policy-grid">
                <label className="alert-field" htmlFor="alert-daily-start">
                  <span>每日免打扰开始（UTC+8）</span>
                  <input id="alert-daily-start" data-slot="input" type="text" placeholder="23:00" value={currentPolicyDraft.dailyQuietStart}
                    disabled={writeBlocked || !policy.available}
                    onChange={e => setPolicyDraft({ ...currentPolicyDraft, dailyQuietStart: e.target.value })} />
                </label>
                <label className="alert-field" htmlFor="alert-daily-end">
                  <span>每日免打扰结束（UTC+8）</span>
                  <input id="alert-daily-end" data-slot="input" type="text" placeholder="07:30" value={currentPolicyDraft.dailyQuietEnd}
                    disabled={writeBlocked || !policy.available}
                    onChange={e => setPolicyDraft({ ...currentPolicyDraft, dailyQuietEnd: e.target.value })} />
                </label>
                <label className="alert-field" htmlFor="alert-quiet-reason">
                  <span>静默原因（可选）</span>
                  <input id="alert-quiet-reason" data-slot="input" type="text" maxLength={80} placeholder="例：版本发布与参数调整" value={currentPolicyDraft.quietReason}
                    disabled={writeBlocked || !policy.available}
                    onChange={e => setPolicyDraft({ ...currentPolicyDraft, quietReason: e.target.value })} />
                </label>
                <label className="alert-field" htmlFor="alert-storm-window">
                  <span>风暴折叠窗口（秒，10–600）</span>
                  <input id="alert-storm-window" data-slot="input" type="text" inputMode="numeric" value={currentPolicyDraft.stormWindowSec}
                    disabled={writeBlocked || !policy.available}
                    onChange={e => setPolicyDraft({ ...currentPolicyDraft, stormWindowSec: e.target.value })} />
                </label>
                <label className="alert-field" htmlFor="alert-storm-threshold">
                  <span>同签名放行上限（条，2–50）</span>
                  <input id="alert-storm-threshold" data-slot="input" type="text" inputMode="numeric" value={currentPolicyDraft.stormThreshold}
                    disabled={writeBlocked || !policy.available}
                    onChange={e => setPolicyDraft({ ...currentPolicyDraft, stormThreshold: e.target.value })} />
                </label>
                <label className="alert-field" htmlFor="alert-restart-window">
                  <span>重启合并窗口（秒，10–180）</span>
                  <input id="alert-restart-window" data-slot="input" type="text" inputMode="numeric" value={currentPolicyDraft.restartWindowSec}
                    disabled={writeBlocked || !policy.available}
                    onChange={e => setPolicyDraft({ ...currentPolicyDraft, restartWindowSec: e.target.value })} />
                </label>
              </div>
              <div className="alert-check-group">
                <label className="alert-check-row" htmlFor="alert-daily-enabled">
                  <input id="alert-daily-enabled" type="checkbox" role="switch" data-slot="switch" checked={currentPolicyDraft.dailyQuietEnabled}
                    disabled={writeBlocked || !policy.available}
                    onChange={e => setPolicyDraft({ ...currentPolicyDraft, dailyQuietEnabled: e.target.checked })} />
                  <span>启用每日 UTC+8 免打扰时段</span>
                </label>
                <label className="alert-check-row" htmlFor="alert-quiet-allow-p0">
                  <input id="alert-quiet-allow-p0" type="checkbox" role="switch" data-slot="switch" checked={currentPolicyDraft.quietAllowP0}
                    disabled={writeBlocked || !policy.available}
                    onChange={e => setPolicyDraft({ ...currentPolicyDraft, quietAllowP0: e.target.checked })} />
                  <span>静默期间仍放行 P0 资金与安全紧急告警（推荐开启）</span>
                </label>
                <label className="alert-check-row" htmlFor="alert-restart-coalesce">
                  <input id="alert-restart-coalesce" type="checkbox" role="switch" data-slot="switch" checked={currentPolicyDraft.restartCoalesceEnabled}
                    disabled={writeBlocked || !policy.available}
                    onChange={e => setPolicyDraft({ ...currentPolicyDraft, restartCoalesceEnabled: e.target.checked })} />
                  <span>合并正常重启的启动与 Apyx / CEX 自动恢复通知（故障与恢复拦截绝不延迟）</span>
                </label>
                <label className="alert-check-row" htmlFor="alert-restart-suppress-stop">
                  <input id="alert-restart-suppress-stop" type="checkbox" role="switch" data-slot="switch" checked={currentPolicyDraft.restartSuppressStop}
                    disabled={writeBlocked || !policy.available}
                    onChange={e => setPolicyDraft({ ...currentPolicyDraft, restartSuppressStop: e.target.checked })} />
                  <span>常规停止信号（SIGTERM）抑制独立停服推送（默认开启实现重启 4→1；关闭后仅在升级重启时抑制）</span>
                </label>
              </div>
              <p className="muted">定时运行摘要已设置安全下限 {policy.minSummaryMinutes} 分钟（设置页修改），并与主通道共用飞书限流（code 11233）退避保护。</p>
              {policyMsg ? <Callout tone={policyMsg.tone === 'ok' ? 'success' : 'error'} role={policyMsg.tone === 'ok' ? 'status' : 'alert'}><span data-feishu-policy-message>{policyMsg.text}</span></Callout> : null}
              <div className="form-actions">
                <button type="submit" className="button primary" data-policy-save disabled={writeBlocked || !policy.available || policyDraft === null} title={policyDraft === null ? '尚未修改静默或折叠策略' : undefined}>保存策略</button>
                {policyDraft !== null ? <button type="button" className="button secondary" disabled={busy !== null} onClick={() => { setPolicyDraft(null); setPolicyMsg(null); }}>撤销修改</button> : null}
              </div>
            </form>
          </div>
        </section>
      ) : null}

      {/* 3. 备用告警通道（Telegram / 防 SSRF 白名单 HTTPS Webhook） */}
      {fallback && currentTriggerDraft ? (
        <section className="panel" id="feishu-fallback" aria-label="备用告警通道" data-feishu-fallback>
          <div className="section-head">
            <h2>备用告警通道（单点故障兜底）</h2>
            <span className="small-note">独立 0600 凭据文件 · 脱敏展示绝不回显密钥</span>
          </div>
          <div className="panel-body">
            {!fallback.available ? <Callout tone="error" role="alert">{fallback.error ?? '备用通道配置不可用'}</Callout> : null}
            <div className="alert-trigger-bar">
              <label className="alert-check-row" htmlFor="fallback-trigger-p0">
                <input id="fallback-trigger-p0" type="checkbox" role="switch" data-slot="switch" checked={currentTriggerDraft.triggerOnP0}
                  disabled={writeBlocked || !fallback.available}
                  onChange={e => setTriggerDraft({ ...currentTriggerDraft, triggerOnP0: e.target.checked })} />
                <span>P0 紧急告警同步发往备用通道</span>
              </label>
              <label className="alert-check-row" htmlFor="fallback-trigger-fail">
                <input id="fallback-trigger-fail" type="checkbox" role="switch" data-slot="switch" checked={currentTriggerDraft.triggerOnPrimaryFailure}
                  disabled={writeBlocked || !fallback.available}
                  onChange={e => setTriggerDraft({ ...currentTriggerDraft, triggerOnPrimaryFailure: e.target.checked })} />
                <span>飞书连续失败或触发限流时兜底</span>
              </label>
              <label className="alert-inline-num" htmlFor="fallback-fail-threshold">
                <span>连续失败阈值</span>
                <input id="fallback-fail-threshold" data-slot="input" type="text" inputMode="numeric" value={currentTriggerDraft.failureThreshold}
                  disabled={writeBlocked || !fallback.available}
                  onChange={e => setTriggerDraft({ ...currentTriggerDraft, failureThreshold: e.target.value })} />
              </label>
              <button type="button" className="button secondary" disabled={writeBlocked || !fallback.available || triggerDraft === null} title={triggerDraft === null ? '尚未修改触发规则' : undefined} onClick={() => void handleSaveFallbackTrigger()}>保存触发规则</button>
            </div>

            <div className="alert-channel-grid">
              {/* Telegram Bot */}
              <div className="alert-channel-card" data-fallback-telegram>
                <div className="alert-channel-head">
                  <h3>Telegram Bot</h3>
                  <span className={`alert-tag ${fallback.telegram.configured && fallback.telegram.enabled ? 'alert-tag-ok' : ''}`}>
                    {fallback.telegram.configured ? (fallback.telegram.enabled ? '已启用' : '已配置（停用）') : '未配置'}
                  </span>
                </div>
                {fallback.telegram.configured ? (
                  <dl className="facts">
                    <dt>Chat ID</dt><dd className="mono">{fallback.telegram.chatIdMasked}</dd>
                    <dt>Token 指纹</dt><dd className="mono">{fallback.telegram.tokenHint}</dd>
                    <dt>最近送达</dt><dd>{fallback.telegram.lastSentAt ? stamp(fallback.telegram.lastSentAt) : '尚未发送'}</dd>
                    {fallback.telegram.lastError ? <><dt>最近错误</dt><dd className="err">{fallback.telegram.lastError}</dd></> : null}
                  </dl>
                ) : <p className="muted">固定直连 api.telegram.org，不受内网探测风险影响。</p>}
                <label className="alert-check-row" htmlFor="fallback-tg-enabled">
                  <input id="fallback-tg-enabled" type="checkbox" role="switch" data-slot="switch" checked={currentTgEnabled}
                    disabled={writeBlocked || !fallback.available}
                    onChange={e => setTgEnabled(e.target.checked)} />
                  <span>启用 Telegram 兜底</span>
                </label>
                <label className="alert-field" htmlFor="fallback-tg-token">
                  <span>Bot Token{fallback.telegram.configured ? '（留空保持原值）' : ''}</span>
                  <input id="fallback-tg-token" data-slot="input" type="password" autoComplete="off"
                    placeholder={fallback.telegram.configured ? '已配置，留空不修改' : '123456789:ABCdef...'}
                    value={tgToken} disabled={writeBlocked || !fallback.available}
                    onChange={e => setTgToken(e.target.value)} />
                </label>
                <label className="alert-field" htmlFor="fallback-tg-chat">
                  <span>Chat ID{fallback.telegram.configured ? '（留空保持原值）' : ''}</span>
                  <input id="fallback-tg-chat" data-slot="input" type="text" autoComplete="off"
                    placeholder={fallback.telegram.configured ? (fallback.telegram.chatIdMasked ?? '留空不修改') : '-1001234567890 或 @channel'}
                    value={tgChatId} disabled={writeBlocked || !fallback.available}
                    onChange={e => setTgChatId(e.target.value)} />
                </label>
                <div className="form-actions">
                  <button type="button" className="button primary" data-fallback-tg-save disabled={writeBlocked || !fallback.available} onClick={() => void handleSaveTelegram()}>保存 Telegram</button>
                  <button type="button" className="button secondary" data-fallback-tg-test disabled={writeBlocked || !fallback.available || !fallback.telegram.configured} onClick={() => void handleTestFallback('telegram')}>发送测试</button>
                  {fallback.telegram.configured ? <button type="button" className="button danger" data-fallback-tg-remove disabled={writeBlocked} onClick={() => void handleRemoveFallback('telegram')}>移除</button> : null}
                </div>
              </div>

              {/* Custom HTTPS Webhook */}
              <div className="alert-channel-card" data-fallback-webhook>
                <div className="alert-channel-head">
                  <h3>自定义 HTTPS Webhook</h3>
                  <span className={`alert-tag ${fallback.webhook.configured && fallback.webhook.enabled ? 'alert-tag-ok' : ''}`}>
                    {fallback.webhook.configured ? (fallback.webhook.enabled ? '已启用' : '已配置（停用）') : '未配置'}
                  </span>
                </div>
                {fallback.webhook.configured ? (
                  <dl className="facts">
                    <dt>目标域名</dt><dd className="mono">{fallback.webhook.urlMasked}</dd>
                    <dt>签名密钥</dt><dd>{fallback.webhook.hasSecret ? '已配置（HMAC-SHA256）' : '未配置'}</dd>
                    <dt>最近送达</dt><dd>{fallback.webhook.lastSentAt ? stamp(fallback.webhook.lastSentAt) : '尚未发送'}</dd>
                    {fallback.webhook.lastError ? <><dt>最近错误</dt><dd className="err">{fallback.webhook.lastError}</dd></> : null}
                  </dl>
                ) : <p className="muted">仅允许防 SSRF 白名单内的 HTTPS 443 端点，禁止重定向与内网 IP 解析。</p>}
                <label className="alert-check-row" htmlFor="fallback-wh-enabled">
                  <input id="fallback-wh-enabled" type="checkbox" role="switch" data-slot="switch" checked={currentWhEnabled}
                    disabled={writeBlocked || !fallback.available}
                    onChange={e => setWhEnabled(e.target.checked)} />
                  <span>启用 Webhook 兜底</span>
                </label>
                <label className="alert-field" htmlFor="fallback-wh-url">
                  <span>HTTPS Webhook 地址{fallback.webhook.configured ? '（留空保持原值）' : ''}</span>
                  <input id="fallback-wh-url" data-slot="input" type="password" autoComplete="off"
                    placeholder={fallback.webhook.configured ? (fallback.webhook.urlMasked ?? '留空不修改') : 'https://hooks.slack.com/services/...'}
                    value={whUrl} disabled={writeBlocked || !fallback.available}
                    onChange={e => setWhUrl(e.target.value)} />
                </label>
                <label className="alert-field" htmlFor="fallback-wh-secret">
                  <span>签名密钥（可选，留空保持原值）</span>
                  <input id="fallback-wh-secret" data-slot="input" type="password" autoComplete="off"
                    placeholder={fallback.webhook.hasSecret ? '已配置，填写新值将覆盖' : '可选，8–256 位 ASCII'}
                    value={whSecret} disabled={writeBlocked || !fallback.available || whClearSecret}
                    onChange={e => setWhSecret(e.target.value)} />
                </label>
                {fallback.webhook.hasSecret ? (
                  <label className="alert-check-row" htmlFor="fallback-wh-clear-secret">
                    <input id="fallback-wh-clear-secret" type="checkbox" checked={whClearSecret}
                      disabled={writeBlocked || !fallback.available}
                      onChange={e => { setWhClearSecret(e.target.checked); if (e.target.checked) setWhSecret(''); }} />
                    <span>保存时清除已有签名密钥</span>
                  </label>
                ) : null}
                <p className="muted">白名单域名：{fallback.allowedWebhookHosts.join('、')}</p>
                <div className="form-actions">
                  <button type="button" className="button primary" data-fallback-wh-save disabled={writeBlocked || !fallback.available} onClick={() => void handleSaveWebhook()}>保存 Webhook</button>
                  <button type="button" className="button secondary" data-fallback-wh-test disabled={writeBlocked || !fallback.available || !fallback.webhook.configured} onClick={() => void handleTestFallback('webhook')}>发送测试</button>
                  {fallback.webhook.configured ? <button type="button" className="button danger" data-fallback-wh-remove disabled={writeBlocked} onClick={() => void handleRemoveFallback('webhook')}>移除</button> : null}
                </div>
              </div>
            </div>

            {fallbackMsg ? <Callout tone={fallbackMsg.tone === 'ok' ? 'success' : 'error'} role={fallbackMsg.tone === 'ok' ? 'status' : 'alert'}><span data-feishu-fallback-message>{fallbackMsg.text}</span></Callout> : null}
          </div>
        </section>
      ) : null}
    </> : null}

    {/* 4. 各模块飞书通知分类开关 */}
    {data.groups.map(group => <section className="panel" id={`feishu-group-${group.id}`} key={group.id} aria-label={`${group.name}的飞书告警`} data-feishu-alert-group={group.id}>
      <div className="section-head"><h2>{group.name}</h2><span className="small-note">{groupSummary(group)}</span></div>
      <div className="table-wrap"><table className="data feishu-alert-table">
        <thead><tr><th>告警与包含的消息</th><th className="num alert-stamp">最近修改</th><th>飞书通知</th></tr></thead>
        <tbody>{group.categories.map(item => {
          const id = `feishu-alert-${item.id}`;
          return <tr key={item.id} data-feishu-alert={item.id}>
            <td className="alert-name"><label htmlFor={id}>{item.name}</label>{item.critical ? <small className="amber">资金与安全</small> : null}<small className="alert-detail">{item.detail}</small></td>
            <td className="num alert-stamp">{item.updatedAt ? stamp(item.updatedAt) : '—'}</td>
            <td><span className="alert-switch">
              <input id={id} type="checkbox" role="switch" data-slot="switch" checked={item.enabled} aria-busy={busy === `switch:${item.id}`}
                disabled={busy !== null || stale || !data.available} onChange={event => void changeSwitch(group, item, event.target.checked)} />
              <span className={item.enabled ? 'ok' : 'muted'}>{item.enabled ? '发送' : '已关闭'}</span>
            </span></td>
          </tr>;
        })}</tbody>
      </table></div>
    </section>)}
  </div>;
}
