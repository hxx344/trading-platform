import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { parseRoute } from './route-parse.ts';
import { OVERVIEW_PATH, OVERVIEW_TIMEOUT_MS, type GlobalRiskOverview } from './overview/overview-model.ts';
import { overviewRetention, prefetchLiveResource } from './use-live-resource.ts';
import './tokens.css';
import './styles.css';
import './shell.css';
import './topbar-status.css';
import './ticker-tape.css';
import './aster.css';

// 在 React 挂载前并行发起首屏核心读请求，消除首帧瀑布等待，由共享 ResourceStore 单飞接管。
prefetchLiveResource('/api/shell', { timeoutMs: 10_000 });
if (parseRoute(window.location.hash).page === 'overview') {
  prefetchLiveResource<GlobalRiskOverview>(OVERVIEW_PATH, { timeoutMs: OVERVIEW_TIMEOUT_MS, retain: overviewRetention });
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
