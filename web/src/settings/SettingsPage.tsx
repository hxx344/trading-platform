import { useRef, useState } from 'react';
import { resetScannerStorage } from '../shared/scanner-cache-scope.ts';
import { api, ApiError } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { CredentialReusePanel } from './CredentialReusePanel.tsx';
import { ImportPanel } from './ImportPanel.tsx';
import { ModuleSwitches } from './ModuleSwitches.tsx';
import { ReadTokenSettings } from './ReadTokenSettings.tsx';
import { SecuritySettingsPanel } from './SecuritySettingsPanel.tsx';
import { READ_TOKEN_PATH, READ_TOKEN_REFRESH_MS, type ReadTokenView } from './read-token-form.ts';
import { stamp } from '../labels.ts';
import { useLiveResource } from '../use-live-resource.ts';
import type { ServiceStatus, SummaryStatus } from '../shared/types.ts';

// Service-wide settings.

// Shared with the status page, so the same read options.
const STATUS_REFRESH_MS = 5_000;

/** The main process's shared Aster client limit: config.json only, shown here so it is known where it is set. */
function Weight({ budget }: { budget: ServiceStatus['budget'] | undefined }) {
  return <section className="panel" id="settings-weight" aria-label="请求权重">
    <div className="section-head"><h2>请求权重</h2><span className="small-note">ASTER 每分钟请求上限</span></div>
    <div className="execution-live-state">
      <p data-budget-limit>主进程共享的 Aster 客户端每分钟上限：{budget ? budget.limitPerMinute : '读取中…'}（config.json 的 budget.limitPerMinute，默认 1200，改后重启服务生效）。</p>
      <p className="muted">这个客户端现在仅由服务保留给共享兼容性检查使用；原 Aster 接针与 CEX 接针均已下线（原生跨所使用独立额度）。当前用量见「运行状态」。</p>
    </div>
  </section>;
}

type Message = { tone: 'ok' | 'err'; text: string } | null;
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The scheduled summary card's interval (kept over config.json once saved here) and a card on demand. */
function SummarySettings({ summary, refresh }: { summary: SummaryStatus | undefined; refresh: () => Promise<void> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [message, setMessage] = useState<Message>(null);
  if (!summary) return null;
  const value = draft ?? String(summary.intervalMinutes);
  const run = async (path: string, body: unknown, done: (status: SummaryStatus) => string, saved: boolean) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true); setMessage(null);
    try {
      const status = await api<SummaryStatus>(path, { body });
      if (saved) setDraft(null);
      setMessage({ tone: 'ok', text: done(status) });
    } catch (error) { setMessage({ tone: 'err', text: errorText(error) }); }
    finally { busyRef.current = false; setBusy(false); void refresh(); }
  };
  const minMinutes = summary.minIntervalMinutes ?? 15;
  const save = () => {
    if (busyRef.current) return;
    const minutes = Number(value.trim());
    if (!/^\d{1,4}$/.test(value.trim()) || (minutes !== 0 && (minutes < minMinutes || minutes > 1440))) {
      setMessage({ tone: 'err', text: `间隔须为 0（关闭）或 ${minMinutes}–1440 的整数分钟（避免触发飞书限流）` });
      return;
    }
    void run('/api/summary/interval', { intervalMinutes: minutes }, status => status.enabled ? `已保存：每 ${status.intervalMinutes} 分钟一张，下一张约 ${stamp(status.nextDueAt)}` : status.intervalMinutes === 0 ? '已保存：定时运行摘要已关闭' : `已保存：每 ${status.intervalMinutes} 分钟；未配置飞书机器人，暂不发送`, true);
  };
  const robot = summary.robot === 'scheduled' ? '定时机器人' : summary.robot === 'event' ? '告警机器人' : null;
  return <section className="panel" id="settings-summary" aria-label="飞书定时运行摘要">
    <div className="section-head"><h2>飞书定时运行摘要</h2><span className="small-note">{robot ? `发往${robot}` : '未配置飞书机器人'}</span></div>
    <div className="execution-live-state"><form className="settings-form form-stack" data-summary-form onSubmit={event => { event.preventDefault(); if (!busyRef.current) save(); }}>
      <fieldset className="settings-form-grid">
        <legend>发送间隔</legend>
        <label htmlFor="summary-interval">
          间隔 <span>分钟</span>
          <input id="summary-interval" data-slot="input" type="text" inputMode="numeric" value={value} disabled={busy} data-summary-interval
            onChange={event => { setDraft(event.target.value); setMessage(null); }} />
          <small>{minMinutes}–1440 分钟，0 关闭（不低于 {minMinutes} 分钟以防飞书限流）；{summary.fromPage ? '当前为页面设置' : `当前沿用 config.json（${summary.configIntervalMinutes} 分钟）`}，保存后以页面为准</small>
        </label>
        <p className="muted">保存后下一张在一个间隔之后发出；「立即发送一张」在几秒内发出（服务刚启动约 2 分钟内会等各模块读到状态再发），之后按间隔继续；没有任何模块段时不发送。</p>
      </fieldset>
      {message?.tone === 'err' ? <p className="message message-error" role="alert" data-summary-message>{message.text}</p> : null}
      <div className="form-actions">
        <button type="submit" className="button primary" data-slot="button" data-summary-save disabled={busy || draft === null} title={draft === null ? '尚未修改发送间隔' : undefined}>保存间隔</button>
        <button type="button" className="button secondary" data-slot="button" data-summary-send disabled={busy || !summary.enabled}
          title={summary.enabled ? undefined : '未配置机器人或已关闭'} onClick={() => void run('/api/summary/send', {}, status => `已排队，约 ${stamp(status.nextDueAt)} 发出；结果见「运行状态」或「日志」`, false)}>立即发送一张</button>
        {draft !== null ? <button type="button" className="button secondary" data-slot="button" disabled={busy} onClick={() => { setDraft(null); setMessage(null); }}>撤销修改</button> : null}
        {message?.tone === 'ok' ? <span className="mint" role="status" data-summary-message>{message.text}</span> : null}
      </div>
    </form></div>
  </section>;
}

type SessionView = { createdAt: number; expiresAt: number | null; count: number };

/** The page's own login: when it ends, and logging out here or on every device (docs/plan.md, page sessions). */
function SessionSettings({ onExpired }: { onExpired: () => void }) {
  const dialog = useDialogGuard();
  const { data } = useLiveResource<SessionView>('/api/session', { intervalMs: STATUS_REFRESH_MS, onExpired });
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const leave = async (all: boolean) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(null);
    try {
      if (all && !await dialog.confirm(`注销全部 ${data?.count ?? ''} 个登录会话？所有浏览器（包括本页）都要重新登录。`, { title: '注销全部设备', confirmLabel: '全部注销', tone: 'danger' })) return;
      if (!dialog.isAlive()) return;
      await api(all ? '/api/session/logout-all' : '/api/session/logout', { body: {} });
      resetScannerStorage();
      window.location.assign('/');
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'session_not_persisted') resetScannerStorage();
      if (!dialog.isAlive()) return;
      // Gone from the running service but not from disk: the cookie is already cleared, so the page would soon fall back
      // to the login form and hide an inline message. Say it before leaving.
      if (failure instanceof ApiError && failure.code === 'session_not_persisted') { await dialog.alert(failure.message, { title: '会话提示', tone: 'warning' }); window.location.assign('/'); return; }
      setError(errorText(failure));
    } finally { busyRef.current = false; if (dialog.isAlive()) setBusy(false); }
  };
  return <section className="panel" id="settings-session" aria-label="登录会话">
    <div className="section-head"><h2>登录会话</h2><span className="small-note">{data ? `共 ${data.count} 个会话` : '读取中'}</span></div>
    <div className="execution-live-state form-stack">
      <p className="muted">本浏览器登录于 {data ? stamp(data.createdAt) : '—'}{data?.expiresAt ? `，不再使用时于 ${stamp(data.expiresAt)} 失效` : ''}。每次登录各自一个会话，7 天未使用或登录满 30 天即失效；设置新登录密码时全部失效。</p>
      {error ? <p className="message message-error" role="alert">{error}</p> : null}
      <div className="form-actions">
        <button type="button" className="button secondary" data-slot="button" disabled={busy} onClick={() => void leave(false)}>退出登录</button>
        <button type="button" className="button secondary" data-slot="button" disabled={busy || !data} onClick={() => void leave(true)}>注销全部设备</button>
      </div>
    </div>
  </section>;
}

const jumpToSection = (id: string) => {
  document.getElementById(id)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
};

export function SettingsPage({ onChanged, onExpired }: { onChanged: () => void; onExpired: () => void }) {
  const [importOffered, setImportOffered] = useState(false);
  const { data, refresh } = useLiveResource<ServiceStatus>('/api/status', { intervalMs: STATUS_REFRESH_MS, onExpired });
  const readToken = useLiveResource<ReadTokenView>(READ_TOKEN_PATH, { intervalMs: READ_TOKEN_REFRESH_MS, onExpired });
  const hasWeight = !data || Boolean(data.budget);
  const jumpCandidates: ReadonlyArray<readonly [string, string] | null> = [
    importOffered ? ['importBox', '工作台导入'] : null,
    data?.modules ? ['moduleSwitches', '模块开关'] : null,
    ['settings-credential-reuse', '跨模块 API 复用'],
    data?.summary ? ['settings-summary', '定时摘要'] : null,
    readToken.data ? ['settings-read-token', '只读令牌'] : null,
    ['settings-session', '登录会话'],
    ['settings-security', '安全加固与 2FA'],
    hasWeight ? ['settings-weight', '请求权重'] : null,
  ];
  const jumpTargets = jumpCandidates.filter((item): item is readonly [string, string] => item !== null);

  return <div className="feature-stack">
    <header className="wb-heading"><div><h1>设置</h1><p>工作台导入、模块开关、跨模块 API 复用、飞书定时摘要、只读令牌与登录会话管理</p></div></header>
    <nav className="tp-jump-bar" aria-label="设置分区快速跳转" data-settings-jump>
      <span className="tp-jump-label">快速跳转</span>
      {jumpTargets.map(([id, label]) => (
        <button key={id} type="button" className="tp-jump-chip" onClick={() => jumpToSection(id)}>{label}</button>
      ))}
    </nav>
    <ImportPanel onImported={onChanged} onOffered={setImportOffered} />
    <ModuleSwitches modules={data?.modules} refresh={refresh} onChanged={onChanged} />
    <CredentialReusePanel onExpired={onExpired} />
    <SummarySettings summary={data?.summary} refresh={refresh} />
    <ReadTokenSettings resource={readToken} />
    <SessionSettings onExpired={onExpired} />
    <SecuritySettingsPanel onExpired={onExpired} />
    {/* Like 运行状态: a service without the shared Aster client (the local previews) has no budget, so no panel. */}
    {data && !data.budget ? null : <Weight budget={data?.budget} />}
  </div>;
}
