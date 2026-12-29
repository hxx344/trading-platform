import { lazy, memo, Suspense, useEffect } from 'react';
import type { MonitorScopes, ShellView } from '../../../src/shell-view.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { readAccessDenied } from '../live-resource.ts';
import { StatePanel } from '../StateViews.tsx';
import type { LiveResource } from '../use-live-resource.ts';
import { disabledNotice, switchLabel, type MonitorControl } from '../monitor/monitor-control.ts';
import { useMonitorControlState } from '../monitor/monitor-state.ts';
// monitor.css 先于懒加载的 MonitorPerpetual（内含 perpetual.css / spread-monitor.css）注入，保持与原行情监控页一致的样式层叠顺序。
import '../monitor/monitor.css';

const loadPerpetual = () => import('./MonitorPerpetual.tsx');
const PerpetualPanel = lazy(() => loadPerpetual().then(m => ({ default: memo(m.PerpetualPanel) })));

export function PerpetualPage({ shell, scopes, onControlChanged, onExpired }: {
  shell: LiveResource<ShellView>;
  scopes: MonitorScopes | null;
  onControlChanged: (market: string, control: MonitorControl) => Promise<void>;
  onExpired: () => void;
}) {
  const { state, pending, switchError, toggle } = useMonitorControlState({ scopes, onControlChanged, onExpired });
  const { data: current, refresh } = state;
  // 开关已开启时与 /api/monitor/state 并行拉取主面板分块；未配置或已关闭时不加载。
  const preload = Boolean(scopes?.perpetual?.enabled);
  useEffect(() => {
    if (!preload) return;
    void loadPerpetual().catch(() => undefined);
  }, [preload]);

  if (!shell.data && (shell.error || shell.status === 'offline')) {
    return <StatePanel kind="error" title="读取合约价差失败" detail={shell.error?.message ?? '网络离线'} />;
  }
  if (shell.data && !shell.data.monitor?.perpetual) {
    return <StatePanel kind="empty" title="本服务没有启用合约价差监控" />;
  }
  if (readAccessDenied(state.error) || (!state.data && (state.status === 'error' || state.status === 'offline'))) {
    return <StatePanel kind="error" title="读取合约价差失败" detail={state.error?.message ?? '网络离线'} />;
  }
  if (!current) return <StatePanel kind="loading" title="加载中…" />;

  const scope = scopes?.perpetual;
  const inFull = current.markets.includes('perpetual');
  const inScopes = Boolean(scope);
  if (!inFull && !inScopes) return <StatePanel kind="empty" title="本服务没有启用合约价差监控" />;

  const readFailure = state.error?.message ?? shell.error?.message;
  const checking = <StatePanel kind={readFailure ? 'error' : 'loading'} title={readFailure ? '行情开关状态待核对' : '正在核对行情开关…'} detail={readFailure}>
    {readFailure && <button type="button" onClick={() => { void refresh(); void shell.refresh(); }}>重新读取</button>}
  </StatePanel>;

  const control = current.controls?.perpetual;
  const confirmed = inFull && !!scope && scope.enabled === (control?.enabled ?? true) && scope.revision === (control?.revision ?? null);
  const busy = pending === 'perpetual', failed = switchError?.market === 'perpetual';
  const controls = confirmed && current.controls && (
    <div className="hub-monitor-controls">
      <span>运行监控</span>
      <button type="button" role="switch" aria-checked={control?.enabled ?? false} aria-busy={busy} aria-label="合约价差运行监控" disabled={!control || pending !== null} onClick={() => void toggle('perpetual')}>
        <span>{switchLabel(control, busy, failed)}</span>
        <i aria-hidden="true" />
      </button>
    </div>
  );
  const off = control?.enabled === false;

  return <div className="monitor-desk">
    <div className="site-shell" data-monitor="perpetual"><div className="monitor-main">
      {controls && <div className="hub-nav-row"><span />{controls}</div>}
      {failed && <p className="hub-control-notice" role="alert">{switchError.text}</p>}
      {confirmed && control?.error && <p className="hub-control-notice" role="alert">{control.error}</p>}
      {!confirmed ? checking
        : off ? <p className="notice" role="status">{disabledNotice('perpetual')}</p>
        : <LazyBoundary key="perpetual" what="合约价差" className="notice">
          <Suspense fallback={<StatePanel kind="loading" title="加载中…" />}>
            <PerpetualPanel
              cacheRevision={control?.revision ?? null}
              crossExAvailable={shell.data?.modules.crossExKoru === true}
              nativeSpreadAvailable={shell.data?.modules.nativeSpread === true || shell.data?.modules.oil === true}
              varScreenerAvailable={shell.data?.modules.varScreener === true}
              onExpired={onExpired}
            />
          </Suspense>
        </LazyBoundary>}
    </div></div>
  </div>;
}
