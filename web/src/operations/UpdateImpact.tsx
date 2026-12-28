import { ApiError } from '../api.ts';
import { OVERVIEW_PATH, OVERVIEW_REFRESH_MS, OVERVIEW_TIMEOUT_MS, type GlobalRiskOverview } from '../overview/overview-model.ts';
import { overviewRetention, useCoarseNow, useLiveResource, type LiveResource } from '../use-live-resource.ts';
import { actionLabels, impactText, parseImpact, serviceLabels, services, strategyImpact, unavailable, type Review } from './update-impact-view.ts';
import type { UpdateImpact } from '../../../src/service/update-types.ts';

export function useImpactReview(review: Review | null, onExpired: () => void) {
  const preview = useLiveResource<UpdateImpact | 'changed'>(`/api/update?preview=${encodeURIComponent(review?.version ?? '')}`, {
    enabled: !!review, intervalMs: 60_000, timeoutMs: 13_000, parse: raw => parseImpact(raw, review!), onExpired,
  });
  const overview = useLiveResource<GlobalRiskOverview>(OVERVIEW_PATH, {
    enabled: !!review, intervalMs: OVERVIEW_REFRESH_MS, timeoutMs: OVERVIEW_TIMEOUT_MS, retain: overviewRetention, onExpired,
  });
  const invalid = preview.data === 'changed' || preview.error instanceof ApiError && [401, 403, 409].includes(preview.error.status);
  const loading = preview.status === 'loading' || preview.status === 'paused' ||
    (overview.status === 'loading' && !overview.error) || overview.status === 'paused';
  const impact = preview.status === 'ready' && preview.data && preview.data !== 'changed' ? preview.data : unavailable;
  return { invalid, loading, impact, overview, retry: () => { void preview.refresh(); void overview.refresh(); } };
}

function Strategies({ resource, impact }: { resource: LiveResource<GlobalRiskOverview>; impact: UpdateImpact }) {
  const now = useCoarseNow(1_000, resource.receivedAt);
  const summary = strategyImpact(resource.status === 'ready' && !resource.cached ? resource.data : null, impact, now);
  if (!summary) return <p role="alert">策略总览不可用或已过期，无法核实正在运行的策略和未决任务。</p>;
  const { generatedAt, running, affected, issues, pendingTotal, attentionTotal, partial } = summary;
  const others = running.filter(label => !affected.includes(label));
  return <div className="impact-strategies">
    <div className="update-module-heading"><strong>策略总览{running.length ? ` · ${running.length} 个模块运行中` : ''}</strong><time>{new Date(generatedAt).toLocaleTimeString('zh-CN', { hour12: false })}</time></div>
    {affected.length ? <p className="impact-warning">可能暂停 · {affected.join('、')}</p> : null}
    {others.length ? <p>{affected.length ? '其他运行中模块' : '运行中'} · {others.join('、')}</p> : null}
    {!running.length && !partial ? <p>总览未显示运行中模块。</p> : null}
    {summary.checkMev ? <p className="impact-warning">本机托管的 MEV 可能暂停。远端 Worker 仍可能继续发单，请单独核对。</p> : null}
    {issues.length ? <p className="impact-warning">更新前请核对 {issues.join('、')}。{pendingTotal ? `总览未决 ${pendingTotal} 项。` : ''}{attentionTotal ? `待人工处理或残腿 ${attentionTotal} 项。` : ''}</p> : null}
    {summary.checkDexOrders ? <p className="impact-warning">DEX 在簿挂单需另行核对，未决数仅统计待核项。</p> : null}
    {partial ? <p className="impact-warning">总览数据不完整，请核对相关策略页面。</p> : null}
  </div>;
}

export function ImpactPreview({ result }: { result: ReturnType<typeof useImpactReview> }) {
  if (result.invalid) return <p role="alert">更新状态已变化，请返回重新查看。</p>;
  if (result.loading) return <p role="status">正在核对服务和运行中的策略…</p>;
  const { impact, overview } = result;
  const warning = impact.reason || services.some(name => ['unknown', 'restart'].includes(impact.services[name]) && name !== 'control');
  return <div className="update-impact">
    <p className={warning ? 'impact-warning' : undefined} role="status">{impactText(impact)}</p>
    <ul className="impact-services" aria-label="服务更新预览">
      {services.map(name => {
        const action = impact.services[name];
        const tone = action === 'restart' || action === 'unknown' ? 'unavailable' : action === 'reload' ? 'available' : action === 'keep' ? 'current' : '';
        return <li key={name}>{serviceLabels[name]}<span className={`update-tag ${tone}`}>{actionLabels[action]}</span></li>;
      })}
    </ul>
    <Strategies resource={overview} impact={impact} />
    <p className="impact-note">按版本差异预估。配置、运行环境、健康检查和失败回退可能改变实际重启范围。{impact.reason || overview.error ? <> <button className="text-button" type="button" onClick={result.retry}>重新预览</button></> : null}</p>
  </div>;
}
