import { LoaderCircle, ShieldOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { stamp } from '../labels.ts';
import { isPreDispatchAuthRejection } from '../shared/pre-dispatch-rejection.ts';
import { RequestIds } from '../shared/request-ids.ts';
import { Callout, TableEmpty } from '../StateViews.tsx';
import type { LiveResource } from '../use-live-resource.ts';
import { formatUsd } from './overview-model.ts';
import {
  buildConfigBody,
  buildReleaseBody,
  configFingerprint,
  LOSS_BREAKER_CONFIG_PATH,
  LOSS_BREAKER_EVENT_LABELS,
  LOSS_BREAKER_RELEASE_PATH,
  LOSS_BREAKER_RECEIVER_LABELS,
  LOSS_BREAKER_SCOPE_NOTE,
  LOSS_BREAKER_STATUS_LABELS,
  LOSS_BREAKER_STATUS_TONE,
  LOSS_BREAKER_WRITE_TIMEOUT_MS,
  lossText,
  parseLimitInput,
  parseLossBreakerView,
  releaseConfirmText,
  releaseFingerprint,
  sourceCoverageLabel,
  sourceCoverageTone,
  sourceNetText,
  writeAnswered,
  type ConfigInput,
  type LossBreakerView,
  type ReleaseInput,
} from './loss-breaker-form.ts';

type Pending = { action: 'config'; input: ConfigInput } | { action: 'release'; input: ReleaseInput };
type Notice = { tone: 'success' | 'warning' | 'error'; text: string };

interface Props {
  res: LiveResource<LossBreakerView>;
  /** 404 或 403：服务没有这块接口或无权访问，单块降级。 */
  unavailable: string | null;
  onExpired: () => void;
}

export function LossBreakerPanel({ res, unavailable, onExpired }: Props) {
  const { data, status, error, receivedAt, refresh, commit } = res;
  const { confirm, isAlive } = useDialogGuard();
  const ids = useRef(new RequestIds());
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  // 草稿开始编辑时记下版本号；轮询刷新不覆盖正在编辑的输入。
  const [draft, setDraft] = useState<{ text: string; revision: number } | null>(null);
  // 409 时记下当时的读取时刻，等到更新的读取结果再改用最新版本号。
  const [rebaseAfter, setRebaseAfter] = useState<number | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  // 409 之后载入最新状态，保留输入，下次提交按最新版本号。
  useEffect(() => {
    if (rebaseAfter === null || !data || status !== 'ready' || receivedAt === null || receivedAt <= rebaseAfter) return;
    setDraft(prev => (prev ? { ...prev, revision: data.revision } : prev));
    setRebaseAfter(null);
  }, [rebaseAfter, data, status, receivedAt]);

  if (unavailable) {
    return (
      <section className="panel" data-loss-breaker-panel="" data-loss-breaker-unavailable="">
        <header className="panel-heading"><h2><ShieldOff size={15} aria-hidden="true" />当日亏损熔断</h2></header>
        <p className="panel-note">{unavailable}</p>
        <TableEmpty>本块已降级，总览其他内容不受影响。</TableEmpty>
      </section>
    );
  }

  if (!data) {
    return (
      <section className="panel" data-loss-breaker-panel="">
        <header className="panel-heading"><h2><ShieldOff size={15} aria-hidden="true" />当日亏损熔断</h2></header>
        {status === 'error' || status === 'offline' ? (
          <div className="panel-body">
            <Callout tone="error" action={{ label: '重试读取', onClick: () => void refresh() }}>
              熔断状态暂时无法读取：{error?.message ?? '网络离线'}
            </Callout>
          </div>
        ) : <TableEmpty>正在读取熔断状态…</TableEmpty>}
      </section>
    );
  }

  const view = data;
  const tone = LOSS_BREAKER_STATUS_TONE[view.status];
  const enabled = view.status === 'monitoring' || view.status === 'partial' || view.status === 'tripped';
  const tripped = view.trip !== null;
  const unknown = view.status === 'unknown';
  const readFailed = status === 'error' || status === 'offline';
  const inputText = draft ? draft.text : view.limitUsd === null ? '' : String(view.limitUsd);
  const parsed = parseLimitInput(inputText);
  const limitChanged = parsed.ok && parsed.value !== view.limitUsd;
  const baseRevision = draft ? draft.revision : view.revision;
  const writeBlocked = busy || readFailed || unknown || rebaseAfter !== null;

  async function send(next: Pending) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const raw = next.action === 'config'
        ? await ids.current.run('config', configFingerprint(next.input), requestId => api<unknown>(LOSS_BREAKER_CONFIG_PATH, {
          body: buildConfigBody(next.input, requestId), timeoutMs: LOSS_BREAKER_WRITE_TIMEOUT_MS,
        }), writeAnswered)
        : await ids.current.run('release', releaseFingerprint(next.input), requestId => api<unknown>(LOSS_BREAKER_RELEASE_PATH, {
          body: buildReleaseBody(next.input, requestId), timeoutMs: LOSS_BREAKER_WRITE_TIMEOUT_MS,
        }), writeAnswered);
      setPending(null);
      let fresh: LossBreakerView | null = null;
      try { fresh = parseLossBreakerView(raw); } catch { fresh = null; }
      if (fresh) commit(fresh);
      else void refresh();
      setDraft(null);
      setNotice({ tone: 'success', text: next.action === 'release' ? '已解除熔断，受控策略恢复新开仓。' : next.input.enabled ? `已保存：当日亏损上限 ${formatUsd(next.input.limitUsd)}。` : '已关闭当日亏损熔断。' });
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) onExpired();
      if (!writeAnswered(failure) && !isPreDispatchAuthRejection(failure)) {
        setPending(next);
        setNotice({ tone: 'warning', text: `请求结果未知：${failure instanceof Error ? failure.message : String(failure)}。已保留原请求编号，重试不会重复执行；也可以先刷新核对。` });
      } else {
        setPending(null);
        if (failure instanceof ApiError && failure.status === 409 && failure.code === 'config_changed') {
          const preserveLimit = next.action === 'config' && next.input.enabled;
          // 只有保存启用配置时，旧视图的上限才是用户输入；关闭/解除冲突不能伪造草稿。
          if (preserveLimit && !draft) setDraft({ text: String(next.input.limitUsd), revision: next.input.revision });
          setRebaseAfter(receivedAt ?? 0);
          void refresh();
          setNotice({ tone: 'warning', text: preserveLimit
            ? '熔断设置或状态已在别处变化，已载入最新状态；你输入的上限已保留，请核对后重新提交。'
            : '熔断设置或状态已在别处变化，已载入最新状态，请核对后重新提交。' });
        } else {
          setNotice({ tone: 'error', text: failure instanceof Error ? failure.message : '请求失败' });
        }
      }
    } finally {
      busyRef.current = false;
      if (isAlive()) setBusy(false);
    }
  }

  function submitConfig(nextEnabled: boolean) {
    // 关闭时沿用当前上限，接口要求 limitUsd 始终合法。
    const limit = !nextEnabled && view.limitUsd !== null ? { ok: true as const, value: view.limitUsd } : parseLimitInput(inputText);
    if (!limit.ok) { setNotice({ tone: 'error', text: limit.message }); return; }
    void send({ action: 'config', input: { enabled: nextEnabled, limitUsd: limit.value, revision: baseRevision } });
  }

  async function disable() {
    if (!await confirm('关闭后不再统计当日亏损，也不会拦截受控策略的新开仓。确认关闭？', { title: '关闭当日亏损熔断', confirmLabel: '确认关闭' })) return;
    if (!isAlive()) return;
    submitConfig(false);
  }

  async function release() {
    if (!view.trip) return;
    const ok = await confirm(releaseConfirmText(view), { title: '解除当日亏损熔断', confirmLabel: '确认解除', tone: 'danger' });
    if (!ok || !isAlive()) return;
    void send({ action: 'release', input: { tripId: view.trip.id, revision: view.revision } });
  }

  return (
    <section className={`panel lb-panel ${tone}`} data-loss-breaker-panel="" data-loss-breaker-status={view.status}>
      <header className="panel-heading">
        <h2><ShieldOff size={15} aria-hidden="true" />当日亏损熔断</h2>
        <div className="ov-panel-meta">
          {readFailed ? <span className="warn-text">刷新失败，显示上次结果</span> : null}
          <span className={`ov-pill ${tone}`} data-loss-breaker-pill="">{LOSS_BREAKER_STATUS_LABELS[view.status]}</span>
        </div>
      </header>
      <div className="panel-body">
        {view.trip ? (
          <Callout tone="error">
            <strong>已熔断</strong>（{stamp(view.trip.at)}）：已知亏损 {formatUsd(view.trip.lossUsd)}，达到触发线 {formatUsd(view.trip.thresholdUsd)}。已暂停受控策略的新开仓，平仓、减仓、撤单和对冲照常。只能手动解除，跨日和重启不会自动解除。
          </Callout>
        ) : view.status === 'unknown' ? (
          <Callout tone="error">熔断状态无法读取，已按「状态未知」暂停受控策略的新开仓，平仓和减仓不受影响。{view.error ? `原因：${view.error}` : ''}</Callout>
        ) : view.status === 'partial' ? (
          <Callout tone="warning">覆盖不全：部分来源缺失、过期或没有当日口径，已知亏损可能偏低。{view.stale ? '超过 5 分钟没有完成统计。' : ''}</Callout>
        ) : null}

        <dl className="facts lb-facts">
          <dt>已知净盈亏</dt>
          <dd className={`mono ${view.lossUsd !== null && view.lossUsd > 0 ? 'err' : ''}`} data-loss-breaker-loss="">
            {lossText(view)}
            <span className="muted">（汇总值为正表示亏损，为负表示盈利）</span>
          </dd>
          <dt>触发线</dt>
          <dd className="mono">
            {view.thresholdUsd === null ? '—' : formatUsd(view.thresholdUsd)}
            {view.baselineUsd !== null ? <span className="muted">（今日解除时已亏 {formatUsd(view.baselineUsd)}，触发线已上移）</span> : null}
          </dd>
          <dt>当日上限</dt>
          <dd className="mono">{view.limitUsd === null ? '未设置' : formatUsd(view.limitUsd)}</dd>
          <dt>统计日（北京时间）</dt>
          <dd className="mono">{view.day || '—'}</dd>
          <dt>最近统计</dt>
          <dd>{view.evaluatedAt === null ? '尚未完成' : stamp(view.evaluatedAt)}{view.stale ? <span className="warn-text">（已过期）</span> : null}</dd>
          <dt>覆盖</dt>
          <dd data-loss-breaker-coverage="">{view.covered}/{view.total} 个来源完整</dd>
          {view.receivers ? (
            <>
              <dt>DEX 开仓闸门</dt>
              <dd data-loss-breaker-dex-gate="">{LOSS_BREAKER_RECEIVER_LABELS[view.receivers.dex]}</dd>
              <dt>MEV 开仓闸门</dt>
              <dd data-loss-breaker-mev-gate="">{LOSS_BREAKER_RECEIVER_LABELS[view.receivers.mev]}</dd>
            </>
          ) : null}
        </dl>
        {view.error && view.status !== 'unknown' ? <p className="panel-note err lb-note">统计或存储异常：{view.error}</p> : null}
        <p className="muted lb-scope-note">{LOSS_BREAKER_SCOPE_NOTE}</p>

        {view.sources.length > 0 ? (
          <div className="table-wrap">
            <table className="data lb-source-table" data-loss-breaker-sources="">
              <thead><tr><th>来源</th><th>状态</th><th>当日已实现净额</th><th>说明</th></tr></thead>
              <tbody>
                {view.sources.map(source => (
                  <tr key={source.module} data-loss-breaker-source={source.module}>
                    <td>{source.label}</td>
                    <td><span className={`ov-pill ${sourceCoverageTone(source)}`}>{sourceCoverageLabel(source)}</span></td>
                    <td className={`num ${source.netUsd !== null && source.netUsd < 0 ? 'err' : ''}`}>{sourceNetText(source)}</td>
                    <td className="lb-source-note">
                      {source.note ?? ''}
                      {source.stale && source.asOf !== null ? `${source.note ? '；' : ''}沿用 ${stamp(source.asOf)} 的值` : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : enabled ? <TableEmpty>还没有来源统计结果。</TableEmpty> : null}

        <form className="lb-form" onSubmit={event => { event.preventDefault(); if (!writeBlocked && (!enabled || limitChanged)) submitConfig(true); }}>
          <label className="lb-field">
            <span>当日亏损上限（美元）</span>
            <input
              type="text"
              inputMode="decimal"
              autoComplete="off"
              data-loss-breaker-limit=""
              value={inputText}
              disabled={busy}
              aria-invalid={draft !== null && !parsed.ok ? 'true' : undefined}
              aria-describedby="lb-limit-hint"
              onChange={event => setDraft({ text: event.target.value, revision: draft ? draft.revision : view.revision })}
            />
          </label>
          <small id="lb-limit-hint" className={draft !== null && !parsed.ok ? 'err' : 'muted'}>
            {draft !== null && !parsed.ok ? parsed.message : '1 到 10,000,000 美元，最多两位小数。改上限不会解除已触发的熔断。'}
          </small>
          <div className="lb-actions">
            {!enabled ? (
              <button type="submit" className="button primary" data-loss-breaker-enable="" disabled={writeBlocked || !parsed.ok}>启用</button>
            ) : (
              <>
                <button type="submit" className="button primary" data-loss-breaker-save="" disabled={writeBlocked || !limitChanged}>保存上限</button>
                <button
                  type="button"
                  className="button secondary"
                  data-loss-breaker-disable=""
                  disabled={writeBlocked || tripped}
                  aria-describedby={tripped ? 'lb-disable-reason' : undefined}
                  onClick={() => void disable()}
                >关闭</button>
              </>
            )}
            {draft ? <button type="button" className="button secondary" disabled={busy} onClick={() => { setDraft(null); setNotice(null); }}>撤销修改</button> : null}
            {tripped ? (
              <button type="button" className="button danger" data-loss-breaker-release="" disabled={writeBlocked} onClick={() => void release()}>解除熔断</button>
            ) : null}
            {busy ? <LoaderCircle size={15} className="spin" aria-label="提交中" /> : null}
          </div>
          {tripped ? <small id="lb-disable-reason" className="muted">熔断期间不能关闭，须先解除。解除后同日再亏一个上限才会再次触发。</small> : null}
          {readFailed ? <small className="warn-text">页面数据不是最新，刷新成功前暂停提交。</small> : null}
          {unknown ? <small className="warn-text">熔断状态未知时无法修改设置，请先排查状态库。</small> : null}
        </form>

        {notice ? (
          <Callout tone={notice.tone} action={pending ? { label: '重试（沿用原编号）', onClick: () => void send(pending) } : undefined}>
            <span data-loss-breaker-notice="">{notice.text}</span>
          </Callout>
        ) : null}

        <div className="lb-events" data-loss-breaker-events="">
          <h3>最近事件</h3>
          {view.events.length > 0 ? (
            <ul>
              {view.events.slice(0, 10).map(event => (
                <li key={event.id}>
                  <span className="mono muted">{stamp(event.at)}</span>
                  <span className={`ov-pill ${event.kind === 'tripped' ? 'danger' : event.kind === 'released' ? 'warn' : 'idle'}`}>{LOSS_BREAKER_EVENT_LABELS[event.kind] ?? event.kind}</span>
                  <span className="lb-event-detail">{event.detail}</span>
                </li>
              ))}
            </ul>
          ) : <TableEmpty>暂无事件。</TableEmpty>}
        </div>
      </div>
    </section>
  );
}
