import { requireTradeSession } from './shared/trade-session.ts';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { legacyPerpetualRedirect, parseRoute } from './route-parse.ts';
import { OVERVIEW_PATH, OVERVIEW_TIMEOUT_MS, type GlobalRiskOverview } from './overview/overview-model.ts';
import { overviewRetention, prefetchLiveResource } from './use-live-resource.ts';
import './tokens.css';
import './styles.css';
import './shell.css';
import './topbar-status.css';
import './ticker-tape.css';
import './aster.css';

// 在 React 挂载前同步规范化旧 ?monitor=perpetual#/monitor 深链，并并行发起首屏核心读请求。
const legacyPerpetual = legacyPerpetualRedirect(window.location.href);
if (legacyPerpetual) history.replaceState(history.state, '', legacyPerpetual);
requireTradeSession(() => location.reload());
prefetchLiveResource('/api/shell', { timeoutMs: 10_000 });
if (parseRoute(window.location.hash).page === 'overview') {
  prefetchLiveResource<GlobalRiskOverview>(OVERVIEW_PATH, { timeoutMs: OVERVIEW_TIMEOUT_MS, retain: overviewRetention });
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
