import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CircleAlert, LoaderCircle, Search } from 'lucide-react';
import { api, ApiError } from '../api.ts';
import { parseRollbackPreview, rollbackErrorText, rollbackOverallText, rollbackPreviewPath, ROLLBACK_VERDICT_LABELS } from './rollback-preview-form.ts';
import { ROLLBACK_VERDICTS, type RollbackPreview } from '../../../src/service/rollback-preview-types.ts';

export function RollbackPreviewPanel({ onExpired }: { onExpired: () => void }) {
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState<RollbackPreview | null>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  const preview = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !target.trim()) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true); setError(''); setReport(null);
    try {
      const raw = await api<unknown>(rollbackPreviewPath(target), { signal: controller.signal, timeoutMs: 20_000 });
      setReport(parseRollbackPreview(raw));
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      else setError(rollbackErrorText(cause));
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false); }
    }
  };

  return <section className="rollback-preview" aria-labelledby="rollback-preview-title">
    <div className="update-section-heading"><h3 id="rollback-preview-title">回退兼容性预览</h3><span>只读 · 不切换版本</span></div>
    <p className="rollback-preview-note">输入目标正式版，一次列出当前到目标之间跨过的全部约束。这里只报告，不改配置、数据库或服务。</p>
    <form className="rollback-preview-form" onSubmit={preview}>
      <label htmlFor="rollback-target">目标版本</label>
      <div className="rollback-preview-controls">
        <input id="rollback-target" name="target" value={target} onChange={event => setTarget(event.target.value)} placeholder="例如 v0.164.0" autoComplete="off" spellCheck={false} maxLength={64} required />
        <button type="submit" className="button secondary" disabled={busy || !target.trim()}>{busy ? <LoaderCircle size={16} className="spin" /> : <Search size={16} />}{busy ? '正在读取' : '预览'}</button>
      </div>
    </form>
    {error ? <div className="update-message warning" role="alert"><CircleAlert size={18} /><p>{error}</p></div> : null}
    <div className="rollback-preview-result" aria-live="polite">
      {report?.supported === false ? <div className="update-message warning" role="status"><CircleAlert size={18} /><div><strong>不支持预览这个目标版本</strong><p>{report.reason}</p></div></div> : null}
      {report?.supported ? <>
        <div className={`rollback-overall ${report.overall}`}><strong>{rollbackOverallText(report)}</strong><span>执行面 {report.current} → {report.target} · 规则逐条核对到 {report.reviewedThrough}</span></div>
        <ul className="rollback-counts" aria-label="结论统计">{ROLLBACK_VERDICTS.map(verdict => <li key={verdict} className={verdict}><span>{ROLLBACK_VERDICT_LABELS[verdict]}</span><strong>{report.counts[verdict]}</strong></li>)}</ul>
        {report.items.length === 0 ? <p className="rollback-empty">规则表未登记这段版本的约束，仍须核对 README「回退到旧版本」与模块文档；回退请使用当前安装器。</p> : <ol className="rollback-items">{report.items.map(item => <li key={item.id} className={`rollback-item ${item.verdict}`}>
          <div className="rollback-item-heading"><span className={`update-tag ${item.verdict}`}>{ROLLBACK_VERDICT_LABELS[item.verdict]}</span><h4>{item.title}</h4><small>边界 {item.before}</small></div>
          <p>{item.detail}</p>
          {item.evidence.length ? <ul className="rollback-evidence">{item.evidence.map((line, index) => <li key={index}>{line}</li>)}</ul> : null}
          {item.steps.length ? <div className="rollback-steps"><strong>回退前</strong><ol>{item.steps.map((step, index) => <li key={index}>{step}</li>)}</ol></div> : null}
          <ul className="rollback-sources">{item.sources.map((source, index) => <li key={index}>依据：{source.file} · {source.section}</li>)}</ul>
        </li>)}</ol>}
      </> : null}
    </div>
  </section>;
}
