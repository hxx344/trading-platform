// 系统更新: the sidebar button and dialog of the online update (docs/update.md). Layout and wording follow the workbench's
// src/UpdateStatus.tsx (project-aggregation c03c83f): the nav button with a one-line state, the dialog with a summary,
// warnings, the job's progress, current → latest version with the release notes, a confirm step and the footer buttons.
// Left out (docs/update.md 本次不做): the GitHub token, the deploy mode, the event stream, download progress, the
// new-version popup and stage timings. The page reads GET /api/update through use-live-resource (one read in flight,
// a write's answer voids older reads) every minute, every 2 s while an update runs. While the page follows an update the
// reads go on in a hidden tab, so the reload after success does not wait for the tab to come back; a service found on
// another version than the page loaded with (an update from elsewhere) reloads the page too.
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, Download, LoaderCircle, X } from 'lucide-react';
import { api, ApiError } from '../api.ts';
import { StepUpCancelledError, StepUpUnavailableError } from '../shared/step-up-client.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { StatePanel } from '../StateViews.tsx';
import {
  blockedReason, nextLoaded, nextWatched, parseUpdateView, readsInBackground, reloading, summaryOf, toneOf, updating,
  type UpdatePageState, type UpdateView,
} from './update-view.ts';
import { useLiveResource } from '../use-live-resource.ts';
import type { Review } from './update-impact-view.ts';
import './updates.css';

const IDLE_MS = 60_000;
const ACTIVE_MS = 2_000;
const READ_TIMEOUT_MS = 10_000;
const RELOAD_DELAY = 1_500;

const UpdateDialog = lazy(() => import('./UpdateDialog.tsx').then(m => ({ default: m.UpdateDialog })));

function LoadingUpdateDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = ref.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);
  return <dialog ref={ref} className="tp-dialog" aria-label="正在加载系统更新" onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="tp-dialog-card">
      <header className="tp-dialog-head">
        <div className="tp-dialog-title"><h2>系统更新</h2></div>
        <button type="button" className="icon-button" aria-label="关闭系统更新" onClick={onClose}><X size={18} aria-hidden="true" /></button>
      </header>
      <div className="tp-dialog-body"><StatePanel kind="loading" title="正在加载系统更新…" /></div>
    </div>
  </dialog>;
}

export function UpdateStatus({ onExpired, onOpen }: { onExpired: () => void; onOpen?: () => void }) {
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState<'check' | 'apply' | null>(null);
  const [watched, setWatched] = useState<string | null>(null);
  // The service's version when this page load first read it; a later view on another version reloads the page.
  const [loaded, setLoaded] = useState<string | null>(null);
  const [mountedAt] = useState(() => Date.now());
  // When a confirm went out without an answer; a read received after it settles what the server has.
  const [uncertainAt, setUncertainAt] = useState<number | null>(null);
  const [notice, setNotice] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(false);
  const [background, setBackground] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  const live = useLiveResource<UpdateView>('/api/update', { intervalMs: active ? ACTIVE_MS : IDLE_MS, timeoutMs: READ_TIMEOUT_MS, parse: parseUpdateView, enabled: !missing, background, onExpired });
  const view = live.data;
  const offline = live.status === 'error' || live.status === 'offline';
  const uncertain = uncertainAt !== null && (live.receivedAt === null || live.receivedAt <= uncertainAt);
  // A service without the update answers 404: the button goes away and the reads stop.
  useEffect(() => { if (live.error instanceof ApiError && live.error.status === 404) setMissing(true); }, [live.error]);
  useEffect(() => { if (view) setWatched(current => nextWatched(current, view)); }, [view]);
  useEffect(() => { if (view) setLoaded(current => nextLoaded(current, view)); }, [view]);
  useEffect(() => { if (uncertainAt !== null && !uncertain) setUncertainAt(null); }, [uncertainAt, uncertain]);

  const state: UpdatePageState = { view, offline, busy, watched, uncertain, loaded };
  const reload = reloading(state);
  const wantActive = updating(view) || busy !== null || uncertain || !!view?.checking || (watched !== null && !reload);
  useEffect(() => { setActive(wantActive); }, [wantActive]);
  // Every read re-renders, so a service silent past the limit turns the hidden reads off on the next failed read. The
  // kept error (not the status, which turns 'paused') says the last read failed; a successful read clears it.
  const silentMs = live.error ? Date.now() - (live.receivedAt ?? mountedAt) : 0;
  const wantBackground = readsInBackground(state, silentMs);
  useEffect(() => { setBackground(wantBackground); }, [wantBackground]);

  // A full page load picks up the activated bundle, including after a page-only release.
  useEffect(() => {
    if (!reload) return;
    const timer = setTimeout(() => location.reload(), RELOAD_DELAY);
    return () => clearTimeout(timer);
  }, [reload]);

  if (missing) return null;

  const failed = (error: unknown): boolean => {
    if (error instanceof ApiError && error.status === 401) { onExpired(); return true; }
    return false;
  };
  const check = async () => {
    setBusy('check'); setNotice('');
    try { live.commit(parseUpdateView(await api<unknown>('/api/update/check', { body: {}, timeoutMs: 30_000 }))); }
    catch (error) { if (!failed(error)) { setNotice(error instanceof Error ? error.message : String(error)); void live.refresh(); } }
    finally { setBusy(null); }
  };
  const apply = async ({ from, version }: Review): Promise<boolean> => {
    if (view?.current.version !== from || view.latest?.version !== version || blockedReason(state) !== null) return false;
    setBusy('apply'); setNotice('');
    let answered = false;
    try {
      const raw = await api<unknown>('/api/update/apply', { body: { from, version } });
      answered = true;
      const next = parseUpdateView(raw);
      if (next.pending) setWatched(next.pending.id);
      live.commit(next);
      return true;
    } catch (error) {
      if (failed(error)) return false;
      if (error instanceof ApiError || error instanceof StepUpCancelledError || error instanceof StepUpUnavailableError) setNotice(error.message);
      else {
        // No usable answer: the request may have been written. Confirming stays blocked until a read shows what the server has.
        setUncertainAt(Date.now());
        setNotice(`${answered ? '确认已被接受，但应答无法识别' : error instanceof Error ? error.message : String(error)}；正在读取服务器记录`);
      }
      void live.refresh();
      return false;
    } finally { setBusy(null); }
  };
  const show = () => { onOpen?.(); setOpen(true); void live.refresh(); };
  const close = () => {
    setOpen(false);
    // On a phone the button sat in the closed drawer: focus the menu button instead.
    requestAnimationFrame(() => {
      const mobileMenu = document.querySelector<HTMLButtonElement>('.mobile-menu');
      (mobileMenu?.getClientRects().length ? mobileMenu : trigger.current)?.focus();
    });
  };

  const summary = summaryOf(state);
  const tone = toneOf(state);
  const running = updating(view) || busy === 'apply' || uncertain;
  const checking = !!view?.checking || busy === 'check';
  const needsSetup = view !== null && !view.enabled;

  return <>
    <button ref={trigger} type="button" className={`nav-item update-nav ${tone}`} title={`系统更新：${summary}`} aria-label={`系统更新：${summary}`} aria-haspopup="dialog" onClick={show}>
      {running || checking ? <LoaderCircle size={17} className="spin" aria-hidden="true" /> : <Download size={17} aria-hidden="true" />}<span>系统更新<small>{summary}</small></span><ChevronRight size={15} aria-hidden="true" />
    </button>
    {open ? createPortal(
      <LazyBoundary what="系统更新" className="callout error update-dialog-fallback" onDismiss={close} dismissLabel="关闭">
        <Suspense fallback={<LoadingUpdateDialog onClose={close} />}>
          <UpdateDialog
            state={state} offline={offline} busy={busy} checking={checking} running={running}
            needsSetup={needsSetup} notice={notice} reload={reload}
            onCheck={() => void check()} onApply={apply} onRefresh={() => void live.refresh()}
            onClose={close} onExpired={onExpired}
          />
        </Suspense>
      </LazyBoundary>,
      document.body,
    ) : null}
  </>;
}
