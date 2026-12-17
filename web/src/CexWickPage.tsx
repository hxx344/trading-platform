// CEX 接针（Gate + Bitget -> Binance 同步对冲）交易页（#/cex-wick，docs/cex-wick.md、docs/frontend.md）.
import './varlighter/varlighter.css';
import './cex-wick.css';
import { Suspense, lazy, useCallback, useEffect, useState, type ReactNode } from 'react';
import { CexWickSetupPanel } from './CexWickSetup.tsx';
import { DomainTradeRecovery } from './DomainTradeRecovery.tsx';
import { LazyBoundary } from './LazyBoundary.tsx';
import { Callout, StatePanel } from './StateViews.tsx';
import { useLiveResource } from './use-live-resource.ts';
import { useWrite } from './varlighter/parts.tsx';
import {
  cexWickHref,
  fmtUsd,
  hasActiveWickEngine,
  SOURCE_KIND_LABELS,
  STATUS_TONES,
  WICK_STATUS_LABELS,
  type CexWickStatePayload,
  type CexWickTab,
} from './cex-wick-form.ts';
import { STATE_PATH, STATUS_DOT, TAB_LABELS, TABS } from './cex-wick/CexWickShared.tsx';

const loadOverview = () => import('./cex-wick/OverviewTab.tsx');
const loadUniverse = () => import('./cex-wick/UniverseTab.tsx');
const loadSettings = () => import('./cex-wick/SettingsTab.tsx');
const loadHistory = () => import('./cex-wick/HistoryTab.tsx');
const OverviewTab = lazy(() => loadOverview().then(m => ({ default: m.OverviewTab })));
const UniverseTab = lazy(() => loadUniverse().then(m => ({ default: m.UniverseTab })));
const SettingsTab = lazy(() => loadSettings().then(m => ({ default: m.SettingsTab })));
const HistoryTab = lazy(() => loadHistory().then(m => ({ default: m.HistoryTab })));

const TAB_LOADERS: Record<CexWickTab, () => Promise<unknown>> = {
  overview: loadOverview,
  universe: loadUniverse,
  settings: loadSettings,
  history: loadHistory,
};

export function CexWickPage({ tab, onExpired }: { tab: CexWickTab; onExpired: () => void }) {
  const [fastPoll, setFastPoll] = useState(false);
  const live = useLiveResource<CexWickStatePayload>(STATE_PATH, {
    intervalMs: fastPoll ? 1_500 : 2_500,
    timeoutMs: 10_000,
    onExpired,
  });
  const payload = live.data;
  const pollStale = Boolean(payload && (live.status === 'error' || live.status === 'offline'));
  const activeState = hasActiveWickEngine(payload) ? payload : null;

  useEffect(() => {
    const busy = activeState
      ? activeState.status === 'running'
        || activeState.status === 'shadow'
        || activeState.status === 'pausing'
        || activeState.status === 'draining'
        || activeState.positions.length > 0
      : false;
    setFastPoll(busy);
  }, [activeState]);

  // 首屏状态尚未返回前预取当前页签分块，避免串行加载瀑布。
  useEffect(() => {
    if (payload) return;
    void TAB_LOADERS[tab]().catch(() => {});
  }, [tab, payload]);

  const write = useWrite();
  const [universeReloadKey, setUniverseReloadKey] = useState(0);
  const [historyReloadKey, setHistoryReloadKey] = useState(0);
  const [autoOpenSetup, setAutoOpenSetup] = useState(false);

  const openLiveSetup = useCallback(() => {
    setAutoOpenSetup(true);
    if (typeof window !== 'undefined') window.location.hash = cexWickHref('settings');
  }, []);

  const clearAutoOpenSetup = useCallback(() => {
    setAutoOpenSetup(false);
  }, []);

  const refreshStateOnly = useCallback(async () => {
    await live.refresh();
  }, [live]);

  const refreshAll = useCallback(async () => {
    await live.refresh();
    setUniverseReloadKey(n => n + 1);
    setHistoryReloadKey(n => n + 1);
  }, [live]);

  const statusTone = activeState ? STATUS_TONES[activeState.status] : 'muted';
  const statusText = activeState
    ? activeState.observeOnly && activeState.status === 'stopped'
      ? '观察待启动'
      : WICK_STATUS_LABELS[activeState.status]
    : payload?.setup.stage === 'starting'
      ? payload.setup.observeOnly
        ? '观察初始化中'
        : '初始化核对中'
      : payload?.setup.error
        ? '接入异常'
        : '待配置账户';

  const lazyTab = (node: ReactNode) => (
    <LazyBoundary key={tab} what={TAB_LABELS[tab]} className="callout error">
      <Suspense fallback={<StatePanel kind="loading" title={`加载${TAB_LABELS[tab]}中…`} />}>{node}</Suspense>
    </LazyBoundary>
  );

  return <div className="vl-page cw-page" data-cex-wick>
    <header className="wb-heading">
      <div>
        <h1>CEX 接针</h1>
        {activeState ? (
          activeState.observeOnly ? (
            <div className="cw-account-bar" data-cex-wick-observe-bar>
              <span>
                运行模式：<strong>免 API 观察模式</strong>（Gate + Bitget 公开行情 · 模拟盘与录制）
              </span>
              <span>
                实盘账户：<strong>未接入</strong>（不可启动实盘下单）
              </span>
            </div>
          ) : (
            <div className="cw-account-bar">
              <span>
                Gate：
                <strong>
                  {activeState.account.gateName
                    ? `${activeState.account.gateName} (${activeState.account.gateAccountIdMasked ?? '—'})`
                    : '未接入'}
                </strong>
              </span>
              <span>
                Bitget：
                <strong>
                  {activeState.account.bitgetName
                    ? `${activeState.account.bitgetName} (${SOURCE_KIND_LABELS[activeState.account.bitgetSource ?? 'dedicated']} · ${activeState.account.bitgetAccountIdMasked ?? '—'})`
                    : '未接入'}
                </strong>
              </span>
              <span>
                Binance 对冲：
                <strong>
                  {activeState.account.binanceSource === 'oil' ? '复用 oil' : '独立'} ({activeState.account.binanceAccountIdMasked || '—'})
                </strong>
              </span>
              <span>
                BN 可用 / 权益：
                <strong className="cw-mono">
                  {fmtUsd(activeState.balances.binanceAvailableUsd)} / {fmtUsd(activeState.balances.binanceEquityUsd)}
                </strong>
              </span>
            </div>
          )
        ) : (
          <p className="muted">Gate + Bitget 双所并行接针 + 共享 Binance 永续同步对冲</p>
        )}
      </div>
      <div className="vl-sources">
        <span className={`vl-chip ${STATUS_DOT[statusTone]}`}>
          <i aria-hidden="true" />
          {statusText}
          {activeState ? ` · v${activeState.configRevision}` : ''}
        </span>
      </div>
    </header>

    {activeState ? (
      <nav className="vl-tabs" aria-label="CEX 接针页签">
        {TABS.map(item => (
          <a
            key={item.id}
            href={cexWickHref(item.id)}
            aria-current={tab === item.id ? 'page' : undefined}
          >
            {item.label}
          </a>
        ))}
      </nav>
    ) : null}

    {payload && 'legacyAsterNotice' in payload && payload.legacyAsterNotice?.exists && payload.legacyAsterNotice.unsettled ? (
      <Callout tone="warning">
        <strong>旧版遗留提醒（非阻塞）</strong>：检测到数据目录保留的旧 `aster-wick.sqlite` 仍有未结清记录（
        {payload.legacyAsterNotice.reasons.join('；')}）。新 CEX 接针独立使用 `cex-wick.sqlite`，互不影响。
      </Callout>
    ) : null}

    {activeState ? (
      <DomainTradeRecovery
        domain="cex-wick"
        onAcknowledged={() => {
          write.clear();
          void refreshAll();
        }}
      />
    ) : null}

    {write.message ? (
      <Callout tone={write.message.tone} action={{ label: '知道了', onClick: write.clear }}>
        {write.message.text}
      </Callout>
    ) : null}

    {pollStale ? (
      <Callout tone="warning" action={{ label: '立即重试', onClick: () => void refreshAll() }}>
        <strong>状态轮询中断（{live.error?.message ?? '网络离线'}）</strong>：当前展示的为上次轮询快照，为避免误操作已锁定常规启停与配置写入。
      </Callout>
    ) : null}

    {!payload ? (
      live.status === 'error' || live.status === 'offline'
        ? <StatePanel kind="error" title="读取 CEX 接针模块失败" detail={live.error?.message ?? '网络离线或模块未挂载'} />
        : <StatePanel kind="loading" title="加载 CEX 接针状态…" />
    ) : !activeState ? (
      <CexWickSetupPanel setup={payload.setup} onChanged={refreshStateOnly} />
    ) : tab === 'overview' ? (
      lazyTab(<OverviewTab state={activeState} setup={payload.setup} write={write} refreshAll={refreshAll} onExpired={onExpired} onOpenLiveSetup={openLiveSetup} pollStale={pollStale} />)
    ) : tab === 'universe' ? (
      lazyTab(<UniverseTab state={activeState} reloadKey={universeReloadKey} onExpired={onExpired} />)
    ) : tab === 'settings' ? (
      lazyTab(<SettingsTab state={activeState} setup={payload.setup} write={write} onRefresh={refreshAll} onSetupChanged={refreshStateOnly} pollStale={pollStale} autoOpenSetup={autoOpenSetup} onConsumedAutoOpenSetup={clearAutoOpenSetup} />)
    ) : (
      lazyTab(<HistoryTab state={activeState} reloadKey={historyReloadKey} onExpired={onExpired} />)
    )}
  </div>;
}
