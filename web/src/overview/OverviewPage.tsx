import { useListFilters } from '../shared/use-list-filters.ts';
import {
  Activity,
  BellRing,
  Landmark,
  Layers,
  OctagonAlert,
  RefreshCw,
  Scale,
  ShieldAlert,
  Wallet,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { stamp } from '../labels.ts';
import {
  effectiveL205,
  effectiveOverallLevel,
  formatHealthFactor,
  formatMarginReuseLabel,
  formatPct,
  formatSignedDelta,
  formatSignedPct,
  formatSignedUsd2 as formatSignedUsd,
  formatUsd2 as formatUsd,
  formatVenueModeLabel,
  isAbnormalStrategy,
  KILL_EVENT_STATUS_LABELS,
  KILL_MODULE_STATUS_LABELS,
  L205_RISK_PATH,
  OVERVIEW_PATH,
  OVERVIEW_REFRESH_MS,
  OVERVIEW_TIMEOUT_MS,
  pickWorstDefiPosition,
  RISK_LEVEL_LABELS,
  sortStrategiesByRisk,
  STRATEGY_STATE_LABELS,
  type GlobalRiskOverview,
} from './overview-model.ts';
import { ApiError } from '../api.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { overviewRetention, useLiveResource } from '../use-live-resource.ts';
import { L205QuotaPanel } from './L205QuotaPanel.tsx';
import { L205_REFRESH_MS, parseL205Panel, type L205PanelData } from './l205-quota-form.ts';
import { LossBreakerPanel } from './LossBreakerPanel.tsx';
import {
  LOSS_BREAKER_PATH,
  LOSS_BREAKER_REFRESH_MS,
  lossBreakerRiskLevel,
  parseLossBreakerView,
  type LossBreakerView,
} from './loss-breaker-form.ts';
import './overview.css';

/** 404 表示服务没有这块接口，403 表示当前会话无权访问；两者都只让这一块降级，不再轮询。 */
function blockUnavailable(error: Error | null, what: string): string | null {
  if (!(error instanceof ApiError)) return null;
  if (error.status === 404) return `服务未提供${what}接口（旧版本或未接入）。`;
  if (error.status === 403) return `当前会话无权读取${what}：${error.message}`;
  return null;
}

interface OverviewPageProps {
  onExpired: () => void;
  onOpenKillSwitch: () => void;
  refreshNonce?: number;
}

export function OverviewPage({ onExpired, onOpenKillSwitch, refreshNonce = 0 }: OverviewPageProps) {
  const res = useLiveResource<GlobalRiskOverview>(OVERVIEW_PATH, {
    intervalMs: OVERVIEW_REFRESH_MS,
    timeoutMs: OVERVIEW_TIMEOUT_MS,
    retain: overviewRetention,
    onExpired,
  });
  const { data, status, error, refresh } = res;

  const [{ abnormalOnly }, changeFilters] = useListFilters('overview.strategies', { abnormalOnly: false });
  const prevNonceRef = useRef(refreshNonce);

  // GET /api/risk/l205 只在 overview.l205 未内置（补冲突摘要）或展开额度表单时读取，两处共用一份；404/403 后停读，不重复刷屏。
  const [l205Unavailable, setL205Unavailable] = useState<string | null>(null);
  const [quotaOpen, setQuotaOpen] = useState(false);
  const overviewL205Available = Boolean(data?.l205.available);
  const l205Enabled = Boolean(data) && l205Unavailable === null && (!overviewL205Available || quotaOpen);
  const l205Res = useLiveResource<L205PanelData>(L205_RISK_PATH, {
    intervalMs: L205_REFRESH_MS,
    timeoutMs: OVERVIEW_TIMEOUT_MS,
    parse: parseL205Panel,
    enabled: l205Enabled,
    onExpired,
  });
  const [lbUnavailable, setLbUnavailable] = useState<string | null>(null);
  const lbRes = useLiveResource<LossBreakerView>(LOSS_BREAKER_PATH, {
    intervalMs: LOSS_BREAKER_REFRESH_MS,
    timeoutMs: OVERVIEW_TIMEOUT_MS,
    parse: parseLossBreakerView,
    enabled: Boolean(data) && lbUnavailable === null,
    onExpired,
  });
  useEffect(() => {
    const reason = blockUnavailable(l205Res.error, ' L205 额度');
    if (reason) setL205Unavailable(reason);
  }, [l205Res.error]);
  useEffect(() => {
    const reason = blockUnavailable(lbRes.error, '当日亏损熔断');
    if (reason) setLbUnavailable(reason);
  }, [lbRes.error]);

  const refreshL205 = l205Res.refresh;
  const refreshLossBreaker = lbRes.refresh;
  const refreshAll = useCallback(() => {
    void refresh();
    if (lbUnavailable === null && data) void refreshLossBreaker();
    if (l205Enabled) void refreshL205();
  }, [refresh, refreshLossBreaker, refreshL205, lbUnavailable, l205Enabled, data]);

  useEffect(() => {
    if (refreshNonce !== prevNonceRef.current) {
      prevNonceRef.current = refreshNonce;
      refreshAll();
    }
  }, [refreshNonce, refreshAll]);

  const externalL205 = l205Unavailable === null ? l205Res.data?.summary ?? null : null;
  const l205 = useMemo(
    () => (data ? effectiveL205(data, externalL205) : null),
    [data, externalL205],
  );
  const lossBreakerStatus = lbUnavailable === null ? lbRes.data?.status ?? null : null;
  const overallLevel = useMemo(
    () => lossBreakerRiskLevel(data && l205 ? effectiveOverallLevel(data, l205) : 'normal', lossBreakerStatus),
    [data, l205, lossBreakerStatus],
  );

  const worstDefi = useMemo(
    () => (data ? pickWorstDefiPosition(data.risk.defiHealth) : null),
    [data],
  );

  const marginSummary = useMemo(() => {
    const rows = data?.risk.venueMargins ?? [];
    const fresh = rows.filter(m => !m.stale && !m.error && !m.permissionDenied);
    function highest(key: 'maintMarginRatePct' | 'marginUsagePct') {
      return fresh.reduce<(typeof rows)[number] | null>((best, row) =>
        row[key] !== null && (!best || row[key] > best[key]!) ? row : best, null);
    }
    return { maintenance: highest('maintMarginRatePct'), usage: highest('marginUsagePct'), stale: rows.filter(m => m.stale).length };
  }, [data]);

  const marginProblemCount = useMemo(() => {
    if (!data) return 0;
    return data.risk.venueMargins.filter(
      m => m.permissionDenied || Boolean(m.error),
    ).length;
  }, [data]);

  const sortedStrategies = useMemo(
    () => (data ? sortStrategiesByRisk(data.strategies) : []),
    [data],
  );
  const abnormalStrategyCount = useMemo(
    () => sortedStrategies.filter(isAbnormalStrategy).length,
    [sortedStrategies],
  );
  const visibleStrategies = useMemo(
    () => (abnormalOnly ? sortedStrategies.filter(isAbnormalStrategy) : sortedStrategies),
    [abnormalOnly, sortedStrategies],
  );

  if (!data) {
    if (status === 'error' || status === 'offline') {
      return (
        <section className="ov-page" data-overview-cockpit-error="">
          <StatePanel kind="error" title="总览驾驶舱暂时无法读取" detail={error?.message ?? '网络离线'}>
            <button type="button" className="button primary" onClick={() => void refresh()}>重试读取</button>
          </StatePanel>
        </section>
      );
    }
    return (
      <section className="ov-page" data-overview-cockpit-loading="">
        <StatePanel kind="loading" title="正在汇聚全平台资产、策略与风险快照…" />
      </section>
    );
  }

  const { asset, strategySummary, strategies, risk, alerts, killSwitch } = data;
  const incompleteExposure = risk.dataQuality.partial || risk.symbolExposures.some(row => row.partial)
    || strategies.some(s => s.enabled && s.state === 'error' && (s.key === 'native-spread' || s.key === 'options'));
  const exposureLevel = incompleteExposure && risk.level === 'normal' ? 'warn' : risk.level;
  const historyUnavailable = !killSwitch.available || Boolean(killSwitch.storeError);
  const incompleteLevel = overallLevel === 'normal' && (historyUnavailable || !alerts.available || incompleteExposure);
  const effectiveL205View = l205!;
  const dailyTone = asset.dailyChangeUsd === null ? '' : asset.dailyChangeUsd > 0 ? 'up' : asset.dailyChangeUsd < 0 ? 'down' : '';
  const previous = status !== 'ready' || !!res.cached;
  const assetCardTone = asset.error ? 'danger' : asset.stale || previous ? 'warn' : '';
  const stratCardTone = strategySummary.error > 0 || strategySummary.attention > 0 || strategySummary.attentionTotal > 0
    ? 'danger' : strategySummary.paused > 0 || strategySummary.pendingTotal > 0 ? 'warn' : '';
  const alertCardTone = alerts.unackedCounts.p0 > 0 || effectiveL205View.conflictCount > 0 || effectiveL205View.failClosed
    ? 'danger' : !alerts.available || alerts.unackedCounts.p1 > 0 || effectiveL205View.degradedProviderCount > 0 ? 'warn' : '';
  const lastUnresolvedKs = killSwitch.lastEvent && !killSwitch.lastEvent.allConfirmedStopped ? killSwitch.lastEvent : null;

  return (
    <section className="ov-page" data-overview-cockpit="">
      <header className="ov-header">
        <div className="ov-title-group">
          <div className="ov-title-row">
            <h1>全平台总览驾驶舱</h1>
            <span className={`ov-pill ${incompleteLevel ? 'warn' : overallLevel}`} data-overview-level={overallLevel}>
              {previous ? '上次水位' : '全平台水位'}：{incompleteLevel ? '来源待核' : RISK_LEVEL_LABELS[overallLevel]}
            </span>
          </div>
          <p className="ov-subtitle">
            {previous ? '上次快照 · ' : '只读快照 · '}{stamp(data.generatedAt)}
            {status === 'error' || status === 'offline'
              ? `（刷新失败：${error?.message ?? '网络离线'}，下方为上次快照）`
              : res.cached || (status === 'loading' && !res.resuming)
                ? '（正在同步最新快照…）'
                : ''}
          </p>
        </div>

        <div className="ov-actions">
          <button type="button" className="button secondary" onClick={refreshAll}>
            <RefreshCw size={14} aria-hidden="true" />
            立即刷新
          </button>
          <button
            type="button"
            className="button secondary"
            data-kill-switch-trigger="overview"
            title="打开全局急停风控台（顶栏红色「急停」按钮常驻可达）"
            onClick={onOpenKillSwitch}
          >
            <OctagonAlert size={15} aria-hidden="true" />
            急停风控台
          </button>
        </div>
      </header>

      {lossBreakerStatus === 'tripped' || lossBreakerStatus === 'unknown' ? (
        <Callout tone="error">
          <span data-overview-loss-breaker-alert="">
            {lossBreakerStatus === 'tripped'
              ? '当日亏损熔断已触发：受控策略的新开仓已暂停，平仓、减仓和对冲照常。请在下方「当日亏损熔断」核对后手动解除。'
              : '当日亏损熔断状态未知：已暂停受控策略的新开仓。请在下方「当日亏损熔断」查看原因。'}
          </span>
        </Callout>
      ) : null}

      {lastUnresolvedKs ? (
        <Callout
          tone="error"
          action={{ label: '重新核对并重试急停', onClick: onOpenKillSwitch }}
        >
          <strong>最近一次全局急停存在未确认停止的模块</strong>（{stamp(lastUnresolvedKs.startedAt)}，失败 {lastUnresolvedKs.summary.failed} / 未知 {lastUnresolvedKs.summary.unknown}），请立即核查挂单与持仓。
        </Callout>
      ) : null}

      {risk.dataQuality.partial && risk.dataQuality.note ? (
        <Callout tone="warning">{risk.dataQuality.note}</Callout>
      ) : null}

      {alerts.quietActive ? (
        <Callout tone="info">
          当前处于告警维护静默窗{alerts.quietUntil ? `（至 ${stamp(alerts.quietUntil)}）` : ''}；P0 资金与急停告警默认穿透静默。
        </Callout>
      ) : null}

      {/* 顶部核心 KPI 卡片 */}
      <div className="ov-kpi-grid" data-overview-kpis="">
        <article className={`ov-kpi ${assetCardTone}`}>
          <div className="ov-kpi-head">
            <span className="ov-kpi-head-label"><Wallet size={14} aria-hidden="true" />资产净值</span>
            <a className="ov-kpi-link" href="#/asset">资产账本</a>
          </div>
          <div className="ov-kpi-value">{asset.available && asset.imported ? formatUsd(asset.totalUsd) : '—'}</div>
          <div className="ov-kpi-meta">
            {asset.error ? (
              <span className="err-text">读取异常：{asset.error}</span>
            ) : !asset.available || !asset.imported ? (
              <span>未配置或未导入账本</span>
            ) : (
              <>
                <span className={dailyTone}>
                  日变动 {formatSignedUsd(asset.dailyChangeUsd)}
                  {asset.dailyChangePct !== null ? ` (${formatSignedPct(asset.dailyChangePct)})` : ''}
                </span>
                {asset.stale ? <span className="warn-text">{asset.staleReason ?? '数据陈旧'}</span> : <span>{previous ? '上次快照' : '快照正常'}</span>}
              </>
            )}
          </div>
        </article>

        <article className={`ov-kpi ${stratCardTone}`}>
          <div className="ov-kpi-head">
            <span className="ov-kpi-head-label"><Activity size={14} aria-hidden="true" />运行策略</span>
            <a className="ov-kpi-link" href="#/status">运行状态</a>
          </div>
          <div className="ov-kpi-value">
            {strategySummary.running} / {strategySummary.totalEnabled}
          </div>
          <div className="ov-kpi-meta">
            <span>暂停 {strategySummary.paused}</span>
            <span className={strategySummary.error > 0 ? 'err-text' : ''}>异常 {strategySummary.error}</span>
            <span className={strategySummary.attentionTotal > 0 ? 'err-text' : ''}>待人工/残腿 {strategySummary.attentionTotal}</span>
            <span className={strategySummary.pendingTotal > 0 ? 'warn-text' : ''}>未决 {strategySummary.pendingTotal}</span>
            {strategySummary.simulated ? <span>模拟/观察 {strategySummary.simulated}（不计入）</span> : null}
          </div>
        </article>

        <article className={`ov-kpi ${exposureLevel === 'normal' ? '' : exposureLevel}`}>
          <div className="ov-kpi-head">
            <span className="ov-kpi-head-label"><Scale size={14} aria-hidden="true" />{incompleteExposure ? '已知敞口' : '总敞口'}</span>
            <span className={`ov-pill ${exposureLevel}`}>{RISK_LEVEL_LABELS[exposureLevel]}</span>
          </div>
          <div className="ov-kpi-value">{incompleteExposure && !risk.symbolExposures.length ? '待估价' : formatUsd(risk.totalGrossNotionalUsd)}</div>
          <div className="ov-kpi-meta">
            <span>{incompleteExposure ? '净 Delta 待核' : '净 Delta ' + formatSignedDelta(risk.totalNetDeltaUsd)}</span>
            {marginSummary.maintenance && <span className={`ov-margin-peak ${marginSummary.maintenance.level}`}>最高保证金 {marginSummary.maintenance.venue} {formatPct(marginSummary.maintenance.maintMarginRatePct)}<span>（维持率）</span></span>}
            {marginSummary.usage && <span className={`ov-margin-peak ${marginSummary.usage.level}`}>最高占用 {marginSummary.usage.venue} {formatPct(marginSummary.usage.marginUsagePct)}</span>}
            {marginSummary.stale > 0 && <span className="warn-text">{marginSummary.stale} 个保证金快照陈旧</span>}
            {marginProblemCount > 0 ? (
              <span className="err-text">· {marginProblemCount} 个保证金权限不足/异常</span>
            ) : null}
            {worstDefi ? (
              <span className={worstDefi.level === 'danger' ? 'err-text' : worstDefi.level === 'warn' ? 'warn-text' : ''}>
                · DeFi HF {formatHealthFactor(worstDefi.healthFactor)}
              </span>
            ) : null}
          </div>
        </article>

        <article className={`ov-kpi ${alertCardTone}`}>
          <div className="ov-kpi-head">
            <span className="ov-kpi-head-label"><BellRing size={14} aria-hidden="true" />待确认告警</span>
            <a className="ov-kpi-link" href="#/feishu-alerts">告警治理</a>
          </div>
          <div className="ov-kpi-value">
            {alerts.available ? `P0 ${alerts.unackedCounts.p0} · P1 ${alerts.unackedCounts.p1}` : '告警待核'}
          </div>
          <div className="ov-kpi-meta" data-overview-l205="">
            {alerts.available && <span>未确认共 {alerts.unackedCounts.total} 条</span>}
            {effectiveL205View.available ? (
              <span className={effectiveL205View.conflictCount > 0 || effectiveL205View.failClosed ? 'err-text' : ''}>
                L205 冲突 {effectiveL205View.conflictCount}（占用 {effectiveL205View.claimCount}）
              </span>
            ) : (
              <span>· L205 仲裁未接入（已降级）</span>
            )}
          </div>
        </article>
      </div>

      {/* 当日亏损熔断与 L205 额度（docs/loss-breaker.md），各自降级，不影响其他区块 */}
      <div className="ov-two-col" data-overview-risk-controls="">
        <LossBreakerPanel res={lbRes} unavailable={lbUnavailable} onExpired={onExpired} />
        <L205QuotaPanel
          res={l205Res}
          unavailable={l205Unavailable}
          open={quotaOpen}
          onToggle={setQuotaOpen}
          quotaCount={effectiveL205View.available ? effectiveL205View.quotaCount : null}
          onExpired={onExpired}
        />
      </div>

      {/* 全策略运行健康度矩阵 */}
      <section className="panel" data-overview-strategies="">
        <header className="panel-heading">
          <h2><Layers size={15} aria-hidden="true" />全策略运行健康度总览</h2>
          <div className="ov-panel-meta">
            <span>已启用 {strategySummary.totalEnabled} 个模块{strategySummary.simulated ? `（另有模拟/观察 ${strategySummary.simulated} 个不计入）` : ''}</span>
            <span>· 残腿/待人工 {strategySummary.attentionTotal}</span>
            <span>· 未决任务/挂单 {strategySummary.pendingTotal}</span>
            <button
              type="button"
              className="ov-filter-btn"
              data-overview-abnormal-filter=""
              aria-pressed={abnormalOnly}
              onClick={() => changeFilters({ abnormalOnly: !abnormalOnly })}
            >
              仅看异常（{abnormalStrategyCount}）
            </button>
          </div>
        </header>
        {strategies.length > 0 ? (
          visibleStrategies.length > 0 ? (
            <div className="ov-strategy-grid">
              {visibleStrategies.map(item => (
                <a
                  key={item.key}
                  href={item.href}
                  className={`ov-strategy-card ${item.simulated ? 'simulated' : item.level === 'normal' ? '' : item.level}`}
                  data-strategy-card={item.key}
                  data-strategy-level={item.level}
                >
                  <div className="ov-strategy-top">
                    <span className="ov-strategy-name">{item.label}</span>
                    <span className="ov-strategy-badges">
                      {item.simulated ? <span className="ov-pill idle">不计入</span> : null}
                      {!item.simulated && item.level === 'danger' ? (
                        <span className="ov-pill danger" data-strategy-risk="danger">高危</span>
                      ) : !item.simulated && item.level === 'warn' ? (
                        <span className="ov-pill warn" data-strategy-risk="warn">预警</span>
                      ) : null}
                      <span className={`ov-pill ${item.state}`}>{STRATEGY_STATE_LABELS[item.state]}</span>
                    </span>
                  </div>
                  <div className="ov-strategy-summary">{item.summary}</div>
                  <div className="ov-strategy-counts">
                    <span>活动 {item.activeCount}</span>
                    <span className={item.attentionCount > 0 ? 'err-count' : ''}>待人工 {item.attentionCount}</span>
                    <span className={item.pendingCount > 0 ? 'warn-count' : ''}>未决 {item.pendingCount}</span>
                  </div>
                </a>
              ))}
            </div>
          ) : (
            <TableEmpty>当前所有已启用策略均运行正常，无异常或待处理项。</TableEmpty>
          )
        ) : (
          <TableEmpty>当前服务未挂载活跃策略模块，可前往设置页启用。</TableEmpty>
        )}
      </section>

      {/* 跨策略风险聚合：分标的净 Delta 与 跨所保证金 */}
      <div className="ov-two-col" data-overview-risk="">
        <section className="panel">
          <header className="panel-heading">
            <h2><Scale size={15} aria-hidden="true" />跨策略分标的净 Delta（多空轧差）</h2>
            <span className="ov-panel-meta">
              {incompleteExposure ? risk.symbolExposures.length ? `已估价部分净额 ${formatSignedDelta(risk.totalNetDeltaUsd)} · 总净敞口待核` : '净敞口待核'
                : `总名义 ${formatUsd(risk.totalGrossNotionalUsd)} · 净敞口 ${formatSignedDelta(risk.totalNetDeltaUsd)}`}
            </span>
          </header>
          {risk.symbolExposures.length > 0 ? (
            <div className="table-wrap">
              <table className="data ov-risk-table">
                <thead>
                  <tr>
                    <th>标的</th>
                    <th className="num">多头名义</th>
                    <th className="num">空头名义</th>
                    <th className="num">净 Delta</th>
                    <th className="num">对冲度</th>
                    <th>来源</th>
                    <th>水位</th>
                  </tr>
                </thead>
                <tbody>
                  {risk.symbolExposures.map(row => (
                    <tr key={row.symbol}>
                      <td className="mono">{row.symbol}</td>
                      <td className="num">{formatUsd(row.longNotionalUsd)}</td>
                      <td className="num">{formatUsd(row.shortNotionalUsd)}</td>
                      <td className={`num ${row.netDeltaUsd > 0 ? 'ok' : row.netDeltaUsd < 0 ? 'err' : ''}`}>
                        {row.partial ? <span className="warn-text">缺价，净额待核</span> : formatSignedDelta(row.netDeltaUsd)}
                        {row.manualNetUsd ? <div className="ov-manual-note">含手动 {formatSignedDelta(row.manualNetUsd)}</div> : null}
                      </td>
                      <td className="num">{row.hedgeRatioPct !== null ? formatPct(row.hedgeRatioPct) : '—'}</td>
                      <td>
                        <div className="ov-source-tags">
                          {row.sources.map(src => <span key={src} className="ov-source-tag">{src}</span>)}
                        </div>
                      </td>
                      <td><span className={`ov-pill ${row.level}`}>{RISK_LEVEL_LABELS[row.level]}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <TableEmpty>{incompleteExposure ? '来源不完整，暂不能确认持仓敞口。' : '当前缓存中无跨策略持仓敞口。'}</TableEmpty>
          )}
        </section>

        <section className="panel" data-overview-margins="">
          <header className="panel-heading">
            <h2><ShieldAlert size={15} aria-hidden="true" />跨所保证金水位与维持保证金率</h2>
            <div className="ov-panel-meta">
              <span>{risk.venueMargins.length} 个交易账户快照</span>
              <a className="ov-kpi-link" href="#/settings">跨模块复用</a>
            </div>
          </header>
          {risk.venueMargins.length > 0 ? (
            <>
              <div className="table-wrap">
                <table className="data ov-risk-table">
                  <thead>
                    <tr>
                      <th>交易所 / 域</th>
                      <th className="num">权益</th>
                      <th className="num">可用</th>
                      <th className="num">保证金占用</th>
                      <th className="num">维持率</th>
                      <th>水位</th>
                    </tr>
                  </thead>
                  <tbody>
                    {risk.venueMargins.map((m, idx) => {
                      const modeLabel = formatVenueModeLabel(m.accountMode);
                      const reuseLabel = formatMarginReuseLabel(m.reuseSource);
                      return (
                        <tr key={`${m.source}:${m.venue}:${idx}`} data-margin-venue={m.venue}>
                          <td className="ov-margin-cell">
                            <div className="ov-margin-head">
                              <span className="mono">{m.venue}</span>
                              <span className="muted">({m.source})</span>
                              {modeLabel ? <span className="ov-margin-tag">{modeLabel}</span> : null}
                              {reuseLabel ? <span className="ov-margin-tag reuse">{reuseLabel}</span> : null}
                            </div>
                            {m.uidMasked || m.stale || m.error ? (
                              <div className="ov-margin-sub">
                                {m.uidMasked ? <span className="mono">UID {m.uidMasked}</span> : null}
                                {m.stale ? <span className="warn-text">快照陈旧</span> : null}
                                {m.error ? (
                                  <span className="ov-margin-err">
                                    {m.error}
                                    {m.reuseSource || ((m.venue === 'gate' || m.venue === 'gate-crossex') && m.source !== 'native-spread') ? (
                                      <>
                                        {' '}
                                        <a className="ov-kpi-link" href="#/settings">调整复用</a>
                                      </>
                                    ) : null}
                                  </span>
                                ) : null}
                              </div>
                            ) : null}
                          </td>
                          <td className="num">{formatUsd(m.equityUsd)}</td>
                          <td className="num">{formatUsd(m.availableUsd)}</td>
                          <td className="num">{formatPct(m.marginUsagePct)}</td>
                          <td className="num">{formatPct(m.maintMarginRatePct)}</td>
                          <td>
                            <span className={`ov-pill ${m.level}`}>
                              {m.permissionDenied ? '权限不足' : m.marginGuarded ? '守卫触发' : RISK_LEVEL_LABELS[m.level]}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {risk.venueMargins.some(m => m.venue === 'gate' || m.venue === 'gate-crossex') ? (
                <p className="ov-margin-footnote">
                  Gate 常规账户与 CrossEx 属于独立清算池；其统一/跨所倒数保证金率已统一换算为「保证金 / 权益 %」展示（100% 接近强平线）。
                </p>
              ) : null}
            </>
          ) : (
            <TableEmpty>暂无交易账户保证金缓存快照。</TableEmpty>
          )}
        </section>
      </div>

      {/* DeFi 借贷健康因子与 L205 冲突明细 */}
      {(risk.defiHealth.length > 0 || (effectiveL205View.available && (effectiveL205View.conflictCount > 0 || effectiveL205View.failClosed))) ? (
        <div className="ov-two-col">
          <section className="panel" data-overview-defi="">
            <header className="panel-heading">
              <h2><Landmark size={15} aria-hidden="true" />DeFi 借贷健康因子（Morpho 等）</h2>
              <a className="ov-kpi-link" href="#/apyx/flash-loop">前往循环贷</a>
            </header>
            {risk.defiHealth.length > 0 ? (
              <div className="ov-defi-list">
                {risk.defiHealth.map((item, idx) => (
                  <div key={`${item.protocol}:${item.market}:${idx}`} className={`ov-defi-item ${item.level === 'normal' ? '' : item.level}`}>
                    <div className="ov-defi-head">
                      <strong>{item.protocol} · {item.market}</strong>
                      <span className={`ov-pill ${item.level}`}>{RISK_LEVEL_LABELS[item.level]}</span>
                    </div>
                    <div className="ov-defi-metrics">
                      <div className="ov-defi-metric">
                        <span>健康因子 HF</span>
                        <span>{formatHealthFactor(item.healthFactor)}</span>
                      </div>
                      <div className="ov-defi-metric">
                        <span>当前 / 投影 LTV</span>
                        <span>{formatPct(item.currentLtvPct)} / {formatPct(item.projectedLtvPct)}</span>
                      </div>
                      <div className="ov-defi-metric">
                        <span>清算线 LLTV</span>
                        <span>{formatPct(item.lltvPct)}</span>
                      </div>
                      <div className="ov-defi-metric">
                        <span>抵押 / 债务</span>
                        <span>{formatUsd(item.collateralUsd)} / {formatUsd(item.debtUsd)}</span>
                      </div>
                    </div>
                    {item.note ? <p className="muted">{item.note}</p> : null}
                  </div>
                ))}
              </div>
            ) : (
              <TableEmpty>当前无活跃 DeFi 抵押借贷仓位。</TableEmpty>
            )}
          </section>

          {effectiveL205View.available && (effectiveL205View.conflictCount > 0 || effectiveL205View.failClosed) ? (
            <section className="panel" data-overview-l205-conflicts="">
              <header className="panel-heading">
                <h2><ShieldAlert size={15} aria-hidden="true" />L205 跨策略冲突与仲裁告警</h2>
                <div className="ov-panel-meta">
                  {effectiveL205View.failClosed ? <span className="ov-pill danger">Fail-Closed</span> : null}
                  <span className="ov-pill danger">冲突 {effectiveL205View.conflictCount}</span>
                </div>
              </header>
              <div className="ov-l205-list">
                {effectiveL205View.conflicts.length > 0 ? effectiveL205View.conflicts.map((c, idx) => (
                  <div key={`${c.venue}:${c.symbol}:${idx}`} className="ov-l205-row">
                    <div className="ov-alert-head">
                      <span className="ov-alert-title mono">
                        {c.venue} · {c.symbol}{c.accountMasked ? ` (${c.accountMasked})` : ''}
                      </span>
                      <span className="ov-pill danger">{c.kind}</span>
                    </div>
                    <div className="ov-alert-text">
                      涉及模块：{c.modules.join(' / ') || '—'} · {c.reason}
                    </div>
                  </div>
                )) : (
                  <div className="ov-l205-row">
                    <div className="ov-alert-text">
                      L205 仲裁已进入 Fail-Closed 保护态（异常提供方 {effectiveL205View.degradedProviderCount}），新增开仓将被拦截。
                    </div>
                  </div>
                )}
              </div>
            </section>
          ) : null}
        </div>
      ) : null}

      {/* 待确认高危告警 & 近期急停记录 */}
      <div className="ov-two-col">
        <section className="panel" data-overview-alerts="">
          <header className="panel-heading">
            <h2><BellRing size={15} aria-hidden="true" />待确认（Unacked）高危告警</h2>
            <a className="ov-kpi-link" href="#/feishu-alerts">前往确认与治理</a>
          </header>
          {alerts.recentUnacked.length > 0 ? (
            <div className="ov-alert-list">
              {alerts.recentUnacked.map(item => (
                <div key={item.id} className={`ov-alert-row ${item.severity.toLowerCase()}`}>
                  <div className="ov-alert-head">
                    <span className="ov-alert-title">{item.title}</span>
                    <span className={`ov-pill ${item.severity === 'P0' ? 'danger' : 'warn'}`}>{item.severity}</span>
                  </div>
                  <div className="ov-alert-text">{item.text}</div>
                  <span className="muted">{stamp(item.createdAt)}</span>
                </div>
              ))}
            </div>
          ) : (
            <TableEmpty>{alerts.available ? '当前无待确认的 P0/P1 高危告警。' : '告警来源不可用，请前往告警治理核对。'}</TableEmpty>
          )}
        </section>

        <section className="panel" data-overview-kill-history="">
          <header className="panel-heading">
            <h2><OctagonAlert size={15} aria-hidden="true" />近期全局急停记录</h2>
            <span className="ov-panel-meta">
              {killSwitch.inProgress ? '急停执行中…' : historyUnavailable ? '历史待核' : `保留最近 ${killSwitch.recentEvents.length} 条`}
            </span>
          </header>
          {killSwitch.storeError ? (
            <p className="panel-note err">急停审计库异常：{killSwitch.storeError}</p>
          ) : null}
          {killSwitch.recentEvents.length > 0 ? (
            <div className="ov-ks-list">
              {killSwitch.recentEvents.map(ev => (
                <details
                  key={ev.id}
                  className={`ov-ks-event${ev.allConfirmedStopped ? '' : ' unresolved'}`}
                  open={!ev.allConfirmedStopped}
                >
                  <summary>
                    <span>
                      <strong>{stamp(ev.startedAt)}</strong>
                      {ev.reason ? ` · ${ev.reason}` : ''}
                    </span>
                    <span className={`ov-pill ${ev.status}`}>
                      {KILL_EVENT_STATUS_LABELS[ev.status]}
                    </span>
                  </summary>
                  <div className="ov-ks-event-meta">
                    会话 #{ev.sessionHash} · 暂停 {ev.summary.paused} / 撤单 {ev.summary.cancelled} / 空闲 {ev.summary.idle} / 失败 {ev.summary.failed} / 未知 {ev.summary.unknown}
                  </div>
                  <div className="ov-ks-modules">
                    {ev.modules.map(mod => (
                      <div key={mod.module} className="ov-ks-mod-row">
                        <span>{mod.label}：{mod.message}</span>
                        <span className={`ov-pill ${mod.status}`}>{KILL_MODULE_STATUS_LABELS[mod.status]}</span>
                        {mod.error ? <span className="ov-ks-mod-err">{mod.error}</span> : null}
                      </div>
                    ))}
                  </div>
                </details>
              ))}
            </div>
          ) : (
            <TableEmpty>{historyUnavailable ? '急停历史不可用，请核对各模块状态。' : '尚未触发过一键全局急停。'}</TableEmpty>
          )}
        </section>
      </div>
    </section>
  );
}
