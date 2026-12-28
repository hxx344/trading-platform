import { useEffect, useRef, useState } from 'react';
import { UPDATE_LABEL } from '../../../src/security/step-up-scope.ts';
import { ArrowRight, Check, CircleAlert, Download, LoaderCircle, RefreshCw, X } from 'lucide-react';
import {
  blockedReason, dateTime, jobLabels, jobPhase, outputExpandedByDefault, stepLabels, summaryOf, toneOf, updating,
  type UpdateJob, type UpdatePageState, type UpdateView,
} from './update-view.ts';
import { RollbackPreviewPanel } from './RollbackPreview.tsx';
import { ImpactPreview, useImpactReview } from './UpdateImpact.tsx';
import type { Review } from './update-impact-view.ts';
import './updates-dialog.css';

function JobProgress({ job }: { job: UpdateJob }) {
  const phase = jobPhase(job);
  const [outputOpen, setOutputOpen] = useState(() => outputExpandedByDefault(phase));
  useEffect(() => {
    setOutputOpen(outputExpandedByDefault(phase));
  }, [job.id, job.startedAt, phase]);
  return <section className={`update-progress ${phase === 'done' ? 'succeeded' : phase}`} aria-labelledby="update-progress-title">
    <div className="update-progress-heading"><h3 id="update-progress-title">{phase === 'running' ? <LoaderCircle size={18} className="spin" /> : phase === 'done' ? <Check size={18} /> : <CircleAlert size={18} />}{jobLabels[phase]}{job.version ? ` ${job.version}` : ''}</h3><span>{dateTime(job.at)}</span></div>
    <p role="status">{phase === 'interrupted' ? '更新助手超过时限仍未结束，可能已被中断；请在服务器上查看 journalctl -u trading-platform-update。' : job.message}</p>
    {phase === 'running' && job.step ? <p className="update-job-step">当前步骤：{stepLabels[job.step]}</p> : null}
    {job.output.length ? <details className="update-output" open={outputOpen} onToggle={event => setOutputOpen(event.currentTarget.open)}><summary>安装脚本输出（最近 {job.output.length} 行）</summary><pre>{job.output.join('\n')}</pre></details> : null}
    {phase === 'failed' || phase === 'interrupted' ? <p className="update-progress-note">此处保留上次更新结果，当前版本见下方。</p> : null}
    {phase === 'running' ? <small className="update-progress-note">关闭面板后更新会继续。页面连接恢复后可查看进度。</small> : null}
  </section>;
}

function Versions({ view }: { view: UpdateView }) {
  const { current, latest } = view;
  const tag = view.error ? ['unavailable', '检查未完成'] : !latest ? ['', '尚未检查'] : view.available ? ['available', '可更新'] : ['current', '已是最新'];
  return <ul className="update-modules"><li className="update-module">
    <div className="update-module-heading"><h3>统一交易平台</h3><span className={`update-tag ${tag[0]}`}>{tag[1]}</span></div>
    <div className="update-versions">
      <div><span>当前版本</span><span className="update-version"><strong>{current.version}</strong>{current.commit ? <small>{current.commit.slice(0, 8)}</small> : null}</span></div>
      {latest ? <><ArrowRight size={16} aria-hidden="true" /><div><span>最新正式版</span><span className="update-version"><strong>{latest.version}</strong>{latest.publishedAt ? <small>{dateTime(Date.parse(latest.publishedAt))} 发布</small> : null}</span></div></> : null}
    </div>
    {!current.packaged ? <p className="update-module-note">本机不是用安装脚本装的程序包（开发环境），不能在页面更新。</p> : null}
    {latest ? latest.notes ? <details className="update-release-notes"><summary>更新内容</summary><p>{latest.notes}</p></details> : <p className="update-module-note">该版本未提供更新说明。</p> : null}
  </li></ul>;
}

export interface UpdateDialogProps {
  state: UpdatePageState;
  offline: boolean;
  busy: 'check' | 'apply' | null;
  checking: boolean;
  running: boolean;
  needsSetup: boolean;
  notice: string;
  reload: boolean;
  onCheck: () => void;
  onApply: (version: string) => Promise<boolean>;
  onRefresh: () => void;
  onClose: () => void;
  onExpired: () => void;
}

export function UpdateDialog({
  state, offline, busy, checking, running, needsSetup, notice, reload,
  onCheck, onApply, onRefresh, onClose, onExpired,
}: UpdateDialogProps) {
  const { view } = state;
  const [review, setReview] = useState<Review | null>(null);
  const reviewInvalid = review !== null && (view?.latest?.version !== review.version || view.current.version !== review.from);
  const preview = useImpactReview(reviewInvalid ? null : review, onExpired);
  const cannotConfirm = reviewInvalid || preview.invalid || preview.loading || blockedReason(state) !== null;
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const reviewElement = useRef<HTMLElement>(null);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);
  useEffect(() => {
    if (!review) return;
    reviewElement.current?.focus({ preventScroll: true });
  }, [review]);
  useEffect(() => {
    if (review) reviewElement.current?.scrollIntoView({ block: 'nearest' });
  }, [review, preview.loading]);

  const apply = async () => {
    if (!review || cannotConfirm) return;
    if (await onApply(review.version)) {
      setReview(null);
      closeButton.current?.focus();
    }
  };

  const summary = summaryOf(state);
  const tone = toneOf(state);
  const blocked = blockedReason(state);
  const icon = running || checking || !view ? <LoaderCircle size={22} className="spin" /> : tone === 'attention' ? <CircleAlert size={22} /> : view.available ? <Download size={22} /> : <Check size={22} />;

  return <dialog ref={dialog} className="update-dialog" aria-labelledby="update-title" aria-describedby="update-description" onCancel={event => { event.preventDefault(); onClose(); }}><div className="update-dialog-content">
    <header className="update-header"><div><h2 id="update-title">系统更新</h2><p id="update-description">统一交易平台 · 仅正式版本</p></div><button ref={closeButton} type="button" className="icon-button" aria-label="关闭系统更新" onClick={onClose}><X size={21} /></button></header>
    <div className="update-body">
      {needsSetup ? <div className="update-message setup"><CircleAlert size={20} /><div><strong>先启用在线更新</strong><p>请在服务器上重新运行一次一键部署命令（README「部署（Linux 服务器，root）」），升级后即可在这里更新。</p></div></div>
        : <div className={`update-summary ${tone}`}><span className="update-summary-icon">{icon}</span><div><strong>{summary}</strong><p>{view?.checkedAt ? `上次检查 ${dateTime(view.checkedAt)}` : '检查本机可用的正式版本'}</p></div></div>}
      {offline ? <div className="update-message warning" role="alert"><CircleAlert size={18} /><div><strong>暂时无法连接页面服务</strong><p>恢复连接后会自动读取服务器记录。</p><button type="button" className="text-button" onClick={onRefresh}>重新连接</button></div></div> : null}
      {view?.error ? <div className="update-message warning" role="alert"><CircleAlert size={18} /><div><strong>版本检查未完成</strong><p>{view.error}</p><p>目前无法确认是否为最新正式版本，请稍后重新检查。</p></div></div> : null}
      {view?.pending?.stale ? <div className="update-message warning" role="alert"><CircleAlert size={18} /><div><strong>更新请求没有被执行</strong><p>服务器上的更新助手 2 分钟内没有取走请求。请确认 trading-platform-update.path 在运行（systemctl status trading-platform-update.path），或重新运行一次一键部署命令。</p></div></div> : null}
      {view?.jobError ? <div className="update-message warning" role="alert"><CircleAlert size={18} /><p>{view.jobError}</p></div> : null}
      {notice ? <div className="update-message warning" role="alert"><CircleAlert size={18} /><p>{notice}</p></div> : null}
      {reload ? <div className="update-message setup" role="status"><RefreshCw size={18} className="spin" /><p>更新已完成，正在刷新页面以载入新版本。</p></div> : null}
      {view?.job ? <JobProgress job={view.job} /> : null}
      {view ? <section aria-labelledby="update-modules-title"><div className="update-section-heading"><h3 id="update-modules-title">版本</h3><span>GitHub 正式版</span></div><Versions view={view} /></section> : null}
      {view ? <div hidden={review !== null}><RollbackPreviewPanel onExpired={onExpired} /></div> : null}
      {review ? <section ref={reviewElement} tabIndex={-1} className="update-review" aria-labelledby="update-review-title"><h3 id="update-review-title">{UPDATE_LABEL}</h3>
        <p>{review.from} → {review.version}</p>
        {reviewInvalid ? <p role="alert">版本已变化，请返回重新查看。</p> : <ImpactPreview result={preview} />}
      </section> : view?.available && !running ? <p className="update-footnote">可在这里升级到最新正式版。</p> : null}
    </div>
    <footer className="update-footer">{review ? <>
      <button type="button" className="button secondary" disabled={busy === 'apply'} onClick={() => setReview(null)}>返回</button>
      <button type="button" className="button primary" disabled={cannotConfirm} onClick={() => void apply()}>{busy === 'apply' ? <LoaderCircle size={16} className="spin" /> : <Download size={16} />}确认更新到 {review.version}</button>
    </> : <>
      <button type="button" className="button secondary" disabled={busy !== null || checking || running || needsSetup || !view} onClick={() => { setReview(null); onCheck(); }}><RefreshCw size={16} className={checking ? 'spin' : ''} />{checking ? '正在检查' : '检查更新'}</button>
      {view?.available && view.latest ? <button type="button" className="button primary" disabled={blocked !== null} title={blocked ?? undefined} onClick={() => { if (view.latest) setReview({ from: view.current.version, version: view.latest.version }); }}>{running ? <LoaderCircle size={16} className="spin" /> : <Download size={16} />}{running ? '正在更新' : '查看更新'}</button> : <span className="update-channel">正式版本</span>}
    </>}</footer>
  </div></dialog>;
}
