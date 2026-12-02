import { useRef, useState } from 'react';
import { api } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { Callout, StatePanel } from './StateViews.tsx';
import { stamp } from './labels.ts';
import { useLiveResource } from './use-live-resource.ts';
import { FEISHU_ALERTS_PATH, FEISHU_ALERTS_REFRESH_MS, groupSummary, mutedCount, switchBody, switchConfirm, type AlertCategoryView, type AlertGroupView, type AlertSettingsView } from './feishu-alerts-form.ts';

// The switches of the Feishu alerts that have no setting of their own (docs/feishu-alerts.md). The workbench has no such
// page; this one is put together from the settings and status pages' parts: heading, panels, data tables, the switch.

export function FeishuAlertsPage({ onExpired }: { onExpired: () => void }) {
  const dialog = useDialogGuard();
  const { data, status, error, commit, refresh } = useLiveResource<AlertSettingsView>(FEISHU_ALERTS_PATH, { intervalMs: FEISHU_ALERTS_REFRESH_MS, onExpired });
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const change = async (group: AlertGroupView, item: AlertCategoryView, enabled: boolean) => {
    if (busyRef.current) return;
    const question = switchConfirm(group, item, enabled);
    if (question && !await dialog.confirm(question, { title: '关闭飞书通知', confirmLabel: '关闭通知', tone: 'danger' })) return;
    if (!dialog.isAlive() || busyRef.current) return;
    busyRef.current = item.id; setBusy(item.id); setMessage(null);
    try {
      commit(await api<AlertSettingsView>(FEISHU_ALERTS_PATH, { body: switchBody(item, enabled) }));
      if (dialog.isAlive()) setMessage({ tone: 'ok', text: `已${enabled ? '开启' : '关闭'}「${group.name} · ${item.name}」的飞书通知` });
    } catch (failure) {
      if (dialog.isAlive()) setMessage({ tone: 'err', text: failure instanceof Error ? failure.message : String(failure) });
      void refresh();
    } finally { busyRef.current = null; if (dialog.isAlive()) setBusy(null); }
  };

  if (!data) {
    return status === 'error' || status === 'offline'
      ? <StatePanel kind="error" title="读取飞书告警设置失败" detail={error?.message ?? '网络离线'} />
      : <StatePanel kind="loading" title="加载中…" />;
  }
  const stale = status === 'error' || status === 'offline';
  const { muted, critical } = mutedCount(data);
  return <div className="feature-stack" data-feishu-alerts>
    <header className="wb-heading"><div>
      <h1>飞书告警</h1>
      <p>没有单独设置的飞书通知在这里按类别开关。关闭的类别不再发到飞书，消息仍写入「日志」页。行情阈值告警、合约机会告警、链上折价提醒与定时运行摘要有各自的设置，不在此列。</p>
    </div></header>
    {!data.robot ? <Callout tone="warning">未配置飞书机器人（密钥文件没有 feishu），所有告警只写入日志；开关仍可保存，配置机器人后生效。</Callout> : null}
    {!data.available ? <Callout tone="error" role="alert">{data.error ?? '飞书告警设置不可用'}</Callout> : null}
    {stale ? <Callout tone="warning">刷新失败：{error?.message ?? '网络离线'}（显示的是上次结果，开关暂不可用）</Callout> : null}
    {muted ? <Callout tone={critical ? 'warning' : 'info'} role="status">当前关闭了 {muted} 类通知{critical ? `，其中 ${critical} 类属于资金与安全相关告警` : ''}。</Callout> : null}
    {message ? <Callout tone={message.tone === 'ok' ? 'success' : 'error'} role={message.tone === 'ok' ? 'status' : 'alert'}><span data-feishu-alert-message>{message.text}</span></Callout> : null}
    {data.groups.map(group => <section className="panel" key={group.id} aria-label={`${group.name}的飞书告警`} data-feishu-alert-group={group.id}>
      <div className="section-head"><h2>{group.name}</h2><span className="small-note">{groupSummary(group)}</span></div>
      <div className="table-wrap"><table className="data feishu-alert-table">
        <thead><tr><th>告警与包含的消息</th><th className="alert-stamp">最近修改</th><th>飞书通知</th></tr></thead>
        <tbody>{group.categories.map(item => {
          const id = `feishu-alert-${item.id}`;
          return <tr key={item.id} data-feishu-alert={item.id}>
            <td className="alert-name"><label htmlFor={id}>{item.name}</label>{item.critical ? <small className="amber">资金与安全</small> : null}<small className="alert-detail">{item.detail}</small></td>
            <td className="num alert-stamp">{item.updatedAt ? stamp(item.updatedAt) : '—'}</td>
            <td><span className="alert-switch">
              <input id={id} type="checkbox" role="switch" data-slot="switch" checked={item.enabled} aria-busy={busy === item.id}
                disabled={busy !== null || stale || !data.available} onChange={event => void change(group, item, event.target.checked)} />
              <span className={item.enabled ? 'ok' : 'muted'}>{item.enabled ? '发送' : '已关闭'}</span>
            </span></td>
          </tr>;
        })}</tbody>
      </table></div>
    </section>)}
  </div>;
}
