// 币种阶段研判页头：健康胶囊、后台采样开关、手动刷新、状态提示条与 4 格总览 KPI。
import { RefreshCw } from 'lucide-react';
import type { TokenRegimeStateView } from '../../../src/token-regime/types.ts';
import { Callout } from '../StateViews.tsx';
import { fmtDateTime, readAlphaCandidate45_90Count } from './token-regime-form.ts';

interface Props {
  data: TokenRegimeStateView;
  alphaCandidateCount?: number | null;
  alphaOldWashoutCandidateCount?: number | null;
  stateStale: boolean;
  resuming: boolean;
  stateFailure: string | null;
  detailFailure: string | null;
  savingSampling: boolean;
  refreshing: boolean;
  refreshNote: string | null;
  onRetryState: () => void;
  onToggleSampling: (enabled: boolean) => void;
  onRefresh: () => void;
}

export function TokenRegimeHeader({
  data,
  alphaCandidateCount = null,
  alphaOldWashoutCandidateCount = null,
  stateStale,
  resuming,
  stateFailure,
  detailFailure,
  savingSampling,
  refreshing,
  refreshNote,
  onRetryState,
  onToggleSampling,
  onRefresh,
}: Props) {
  const degradedSources = data.sources.filter(s => s.degraded || !s.ok);
  const awaitingPoll = !data.sources.some(s => s.key === 'bulk_perp');
  const samplingStatus = !data.samplingEnabled ? '后台采样已暂停' : awaitingPoll ? '等待首轮采样' : null;
  const pendingStatus = stateStale ? '总览待核实' : detailFailure !== null ? '详情待核实' : samplingStatus;
  const resolvedAlphaCount = readAlphaCandidate45_90Count(data.kpis) ?? alphaCandidateCount;

  return (
    <>
      <header className="token-regime-head">
        <div className="token-regime-head-main">
          <h1>币种阶段与见顶见底研判</h1>
          <p className="token-regime-sub">
            全市场初筛雷达 → 四维持续追踪 → 6 阶段可解释证据与三联同步叠图复盘（纯只读研判，不自动下单）
          </p>
        </div>
        <div className="token-regime-head-actions">
          <details className="token-regime-health-menu">
            <summary className={`token-regime-pill ${pendingStatus ? 'muted' : degradedSources.length === 0 ? 'ok' : 'warning'}`}>
              {pendingStatus ?? (degradedSources.length === 0
                ? '数据源正常'
                : `部分降级：${degradedSources.map(s => s.label).slice(0, 2).join(' / ')}`)}
            </summary>
            <div className="token-regime-health-pop">
              {stateStale ? <span>上次总览快照 {fmtDateTime(data.generatedAt)}，当前数据源状态未知。</span> : data.sources.map(src => (
                <div key={src.key} className="token-regime-health-row">
                  <strong>{src.label}</strong>
                  <span className={`token-regime-badge ${src.ok && !src.degraded ? 'ok' : src.ok ? 'warning' : 'danger'}`}>
                    {src.ok && !src.degraded ? '正常' : src.ok ? '降级' : '异常'}
                  </span>
                  <small>{src.at ? `${fmtDateTime(src.at)} · ` : ''}{src.detail}{src.error ? ` · ${src.error}` : ''}</small>
                </div>
              ))}
            </div>
          </details>
          <button
            type="button"
            className="button secondary"
            disabled={stateStale || savingSampling || !data.storageAvailable}
            onClick={() => onToggleSampling(!data.samplingEnabled)}
          >
            {stateStale ? '后台采样状态未知' : data.samplingEnabled ? '暂停后台采样' : '恢复后台采样'}
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={stateStale || refreshing || savingSampling || !data.samplingEnabled}
            onClick={onRefresh}
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span>{refreshing ? '刷新中…' : '立即刷新'}</span>
          </button>
        </div>
      </header>

      {stateStale && !resuming ? (
        <Callout tone="warning" action={{ label: '重读总览', onClick: onRetryState }}>
          {stateFailure !== null ? `总览失联（${stateFailure}）` : '正在核对总览'}。上次总览快照 {fmtDateTime(data.generatedAt)}，当前采样开关、告警和数据源状态均未核实。
        </Callout>
      ) : !data.storageAvailable ? (
        <Callout tone="warning">
          独立存储 <code>token-regime.sqlite</code> 当前处于降级只读态：{data.storageError ?? '打开失败'}；观察池、标签与解锁写操作暂不可用（返回 503）。
        </Callout>
      ) : null}
      {stateStale ? null : !data.samplingEnabled ? (
        <Callout tone="warning">
          全市场雷达、观察币采样、外部检索与自动告警已暂停。页面保留历史数据和告警设置，恢复后只续采已启用的币种。
        </Callout>
      ) : !awaitingPoll && data.perpSourceMode === 'public_rest_fallback' ? (
        <Callout tone="info">
          平台 11 所实时永续快照暂未启用或已暂停，初筛雷达已自动切入公开批量 REST 兜底模式。
        </Callout>
      ) : null}
      {refreshNote && !stateStale ? <p className="token-regime-meta" role="status">{refreshNote}</p> : null}

      <section className={`token-regime-kpis${resolvedAlphaCount !== null ? ' has-alpha' : ''}`} aria-label="研判总览指标">
        <div className="panel token-regime-kpi">
          <span className="token-regime-kpi-label">全市场雷达候选</span>
          <strong className="token-regime-kpi-val">{data.kpis.radarCandidateCount}</strong>
          <span className="token-regime-kpi-sub">扫描覆盖 {data.radar.length} 个永续标的</span>
        </div>
        {resolvedAlphaCount !== null ? (
          <div className="panel token-regime-kpi">
            <span className="token-regime-kpi-label">Alpha 45–90d 高控盘</span>
            <strong className="token-regime-kpi-val">{resolvedAlphaCount}</strong>
            <span className="token-regime-kpi-sub">
              {stateStale
                ? '状态待核实'
                : !data.samplingEnabled
                  ? '后台追踪已暂停'
                  : alphaOldWashoutCandidateCount && alphaOldWashoutCandidateCount > 0
                    ? `黄金窗四桶候选 · 另有老币洗盘候选 ${alphaOldWashoutCandidateCount}`
                    : '黄金窗四桶已穿透候选'}
            </span>
          </div>
        ) : null}
        <div className="panel token-regime-kpi">
          <span className="token-regime-kpi-label">深度观察池币种</span>
          <strong className="token-regime-kpi-val">{data.kpis.watchedCount} / {data.kpis.watchedLimit}</strong>
          <span className="token-regime-kpi-sub">
            {stateStale ? '采样状态未知' : data.samplingEnabled ? `${data.watchlist.filter(t => t.enabled).length} 个币种启用四维采样` : '已暂停四维采样'}
          </span>
        </div>
        <div className="panel token-regime-kpi">
          <span className="token-regime-kpi-label">高危派发 / 轧空温床</span>
          <strong className="token-regime-kpi-val">{data.kpis.highRiskOrSqueezeCount}</strong>
          <span className="token-regime-kpi-sub">需重点盯防或捕捉反手结构</span>
        </div>
        <div className="panel token-regime-kpi">
          <span className="token-regime-kpi-label">近 24h 告警次数</span>
          <strong className="token-regime-kpi-val">{data.kpis.alerts24hCount}</strong>
          <span className="token-regime-kpi-sub">
            {stateStale ? '告警状态未知' : !data.samplingEnabled ? '自动告警已暂停' : data.alerts.enabled ? `飞书已开启（${data.alerts.activeRuleCount} 类规则）` : '飞书告警未开启'}
          </span>
        </div>
      </section>
    </>
  );
}
