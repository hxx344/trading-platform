import { useListFilters } from '../shared/use-list-filters.ts';
import {
  ArrowLeft,
  ArrowLeftRight,
  ExternalLink,
  RefreshCw,
  Star,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_FUNDING_ARB_QUERY,
  FUNDING_ARB_BASIS_LABEL as BASIS_LABEL,
  FUNDING_ARB_WINDOW_RULES,
  type FundingArbDetailView,
  type FundingArbStateView,
  type FundingArbVenueId,
} from '../../../src/funding-arb/types.ts';
import { api, ApiError } from '../api.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { createHoverStore, SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';
import { dollars, Projection, ReplayCharts, ScenarioControls } from './FundingArbReturns.tsx';
import {
  historySourceLabel,
  isClearableReadError,
  paybackLabel,
  stabilityLabel,
  stabilitySourceText,
  WatchlistEditor,
  type PendingLegs,
} from './FundingArbShared.tsx';
import {
  buildFundingArbDetailPath,
  buildFundingArbPlotData,
  detailMatrixRows,
  draftFromOpportunity,
  fmtAge,
  fmtAnnPct,
  fmtBps,
  fmtCompactUsd,
  fmtCountdown,
  fmtDateTime,
  fmtDays,
  fmtInterval,
  fmtPctDirect,
  fmtPrice,
  FUNDING_ARB_DETAIL_POLL_MS,
  FUNDING_ARB_READ_TIMEOUT_MS,
  FUNDING_ARB_WATCHLIST_SAVE_PATH,
  fundingArbNativeHref,
  fundingArbXTick,
  isSyntheticSpotVenue,
  parseWatchlistDraft,
  resolveDetailLegPick,
  scenarioValues,
  stabilityGradeTone,
  strategyScenarioValues,
  venueLabel,
  type FundingArbAdlSplitPlan,
  type FundingArbPlotRow,
  type WatchlistFormDraft,
} from './funding-arb-form.ts';

const SETTLED_STATUS_LABEL = {
  ready: '已获取', partial: '部分可用', pending: '回补中', unsupported: '暂不支持',
  unavailable: '暂不可用', error: '读取失败', stale: '已过期',
};

const PLOT_MARGIN = { top: 14, right: 56, bottom: 30 };
const ZERO_REFS = [{ y: 0, color: 'var(--text-tertiary)', dash: '4 4' }] as const;
const HISTORY_LAYERS: readonly PlotLayer[] = [
  { kind: 'area', key: 'diffPct', lower: 0, fill: 'var(--emerald)', opacity: 0.1 },
  { kind: 'line', key: 'longPct', color: 'var(--warning)', width: 1.6, dash: '4 3', active: true },
  { kind: 'line', key: 'shortPct', color: 'var(--accent)', width: 1.6, dash: '4 3', active: true },
  { kind: 'line', key: 'diffPct', color: 'var(--emerald)', width: 2.3, active: true },
];

function AdlSplitBanner({ plan }: { plan: FundingArbAdlSplitPlan }) {
  return (
    <div className="funding-arb-adl-banner" role="region" aria-label="双所空单抗 ADL 分仓方案">
      <div className="funding-arb-watch-top">
        <strong>
          策略 5A · HL + Lighter 50/50 双所空单抗 ADL 分仓方案（名义 ${plan.totalNotionalUsd.toLocaleString('en-US')} ≥ ${plan.thresholdUsd.toLocaleString('en-US')}）
        </strong>
        <span>
          加权毛净年化 <strong className="funding-arb-pos">{fmtAnnPct(plan.weightedNetAnn)}</strong>
          {' · '}扣费加权净年化 <strong className="funding-arb-pos">{fmtAnnPct(plan.weightedNetCapitalApr ?? plan.weightedNetAprAfterCost)}</strong>
          {plan.weightedNetCapitalApr !== null ? ' (91/9 净资本口径)' : ''}
        </span>
      </div>
      <div className="funding-arb-subtitle">
        多 <strong>{plan.longVenueName}</strong> 100% (${plan.totalNotionalUsd.toLocaleString('en-US')}, {fmtAnnPct(plan.longAnn)})
        {' ↔ '}空 <strong>{plan.hlLeg.venueName}</strong> {plan.hlLeg.weightPct}% (${plan.hlLeg.notionalUsd.toLocaleString('en-US')}, {fmtAnnPct(plan.hlLeg.shortAnn)})
        {' + '}空 <strong>{plan.lighterLeg.venueName}</strong> {plan.lighterLeg.weightPct}% (${plan.lighterLeg.notionalUsd.toLocaleString('en-US')}, {fmtAnnPct(plan.lighterLeg.shortAnn)})
        {plan.weightedRoundTripBps !== null ? ` · 综合往返摩擦 ${fmtBps(plan.weightedRoundTripBps)}` : ''}
        {plan.weightedNetUsd !== null ? ` · 预计持有期净额 ${dollars(plan.weightedNetUsd)}` : ''}
      </div>
    </div>
  );
}

export function FundingArbDetailViewPanel({
  assetKey,
  hasNativeSpread,
  initialLegs,
  onExpired,
}: {
  assetKey: string;
  hasNativeSpread: boolean;
  initialLegs: PendingLegs | null;
  onExpired: () => void;
}) {
  const [longVenue, setLongVenue] = useState<FundingArbVenueId | null>(
    initialLegs && initialLegs.assetKey === assetKey ? initialLegs.longVenue : null,
  );
  const [shortVenue, setShortVenue] = useState<FundingArbVenueId | null>(
    initialLegs && initialLegs.assetKey === assetKey ? initialLegs.shortVenue : null,
  );
  const initialQuery = initialLegs?.assetKey === assetKey ? initialLegs.query : null;
  const [scenario, setScenario] = useState(() => scenarioValues(initialQuery ?? DEFAULT_FUNDING_ARB_QUERY));
  const [strategyScenario, setStrategyScenario] = useState(() => strategyScenarioValues(initialQuery ?? DEFAULT_FUNDING_ARB_QUERY));
  const hover = useMemo(createHoverStore, []);
  const [saved, rememberDetail] = useListFilters('funding.detail', {
    hours: [72, 24, 168, 720], execMode: ['taker', 'maker'], varTier: ['1k', 'base', '100k'],
    paybackBasis: ['hist', 'current'], detailScenarioMore: false,
  });
  // 从机会榜带入的测算口径仅供本次查看，只有详情里的手动调整才保存。
  const [detailFilters, setDetailFilters] = useState(() => initialQuery ? {
    ...saved, hours: FUNDING_ARB_WINDOW_RULES[initialQuery.window].hours,
    execMode: initialQuery.execMode, varTier: initialQuery.varTier, paybackBasis: initialQuery.paybackBasis,
  } : saved);
  const { hours, execMode, varTier, paybackBasis, detailScenarioMore } = detailFilters;
  const changeDetail = (patch: Partial<typeof saved>) => {
    setDetailFilters(current => ({ ...current, ...patch }));
    rememberDetail(patch);
  };

  const [wlDraft, setWlDraft] = useState<WatchlistFormDraft | null>(null);
  const [wlSaving, setWlSaving] = useState(false);
  const [wlError, setWlError] = useState<string | null>(null);
  const [wlNotice, setWlNotice] = useState<string | null>(null);
  const [lastDetail, setLastDetail] = useState<FundingArbDetailView | null>(null);
  const mountedRef = useRef(true);
  const wlSavingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const detailPath = useMemo(() => buildFundingArbDetailPath({
    ...scenario,
    ...strategyScenario,
    assetKey,
    longVenue,
    shortVenue,
    hours,
    execMode,
    varTier,
    paybackBasis,
  }), [assetKey, longVenue, shortVenue, hours, execMode, varTier, paybackBasis, scenario, strategyScenario]);

  const detailRes = useLiveResource<FundingArbDetailView>(detailPath, {
    intervalMs: FUNDING_ARB_DETAIL_POLL_MS,
    timeoutMs: FUNDING_ARB_READ_TIMEOUT_MS,
    onExpired,
  });

  useEffect(() => {
    if (detailRes.data && detailRes.data.assetKey === assetKey) {
      setLastDetail(detailRes.data);
    } else if (isClearableReadError(detailRes.error)) {
      setLastDetail(null);
    }
  }, [assetKey, detailRes.data, detailRes.error]);

  const now = useCoarseNow(1000, detailRes.receivedAt);
  const detail = isClearableReadError(detailRes.error) ? null
    : detailRes.data ?? (lastDetail?.assetKey === assetKey ? lastDetail : null);
  const readFailure = detailRes.status === 'offline' ? '网络离线'
    : detailRes.error ? '行情读取失败'
    : detailRes.status !== 'ready' || detailRes.resuming || !detailRes.data ? '正在核对行情' : undefined;
  const matrix = useMemo(() => detail ? detailMatrixRows(detail, now, readFailure) : [], [detail, now, readFailure]);
  const availableVenues = useMemo(() => matrix.filter(item => item.leg).map(item => item.venue), [matrix]);
  const selected = detail?.selectedPair;
  const pair = selected && availableVenues.includes(selected.longVenue) && availableVenues.includes(selected.shortVenue) ? selected : null;
  const activeLong = longVenue ?? selected?.longVenue ?? null;
  const activeShort = shortVenue ?? selected?.shortVenue ?? null;
  const canSwap = !!activeLong && !!activeShort && availableVenues.includes(activeLong)
    && availableVenues.includes(activeShort) && !isSyntheticSpotVenue(activeLong);

  const plotData = useMemo(
    () => (detail ? buildFundingArbPlotData(detail.history.points, detail.hours) : null),
    [detail],
  );
  const xTick = useMemo(() => fundingArbXTick(hours), [hours]);
  const nativeHref = hasNativeSpread ? fundingArbNativeHref(pair) : null;

  const swapLegs = useCallback(() => {
    if (!canSwap) return;
    setLongVenue(activeShort);
    setShortVenue(activeLong);
  }, [activeLong, activeShort, canSwap]);

  const pickLeg = useCallback((side: 'long' | 'short', venue: FundingArbVenueId) => {
    const next = resolveDetailLegPick({ side, venue, activeLong, activeShort, availableVenues });
    if (!next) return;
    setLongVenue(next.longVenue);
    setShortVenue(next.shortVenue);
  }, [activeLong, activeShort, availableVenues]);

  const handleSaveWatchlist = useCallback(async () => {
    if (!wlDraft || wlSavingRef.current) return;
    const parsed = parseWatchlistDraft(wlDraft);
    if (!parsed.ok) {
      setWlError(parsed.error);
      return;
    }
    wlSavingRef.current = true;
    setWlSaving(true);
    setWlError(null);
    try {
      await api<FundingArbStateView>(FUNDING_ARB_WATCHLIST_SAVE_PATH, {
        body: parsed.body,
        timeoutMs: 12_000,
      });
      if (!mountedRef.current) return;
      setWlDraft(null);
      setWlNotice(`已保存自选：${parsed.body.assetKey}（多 ${venueLabel(parsed.body.longVenue)} / 空 ${venueLabel(parsed.body.shortVenue)}）`);
      void detailRes.refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setWlError(error instanceof Error ? error.message : '保存自选失败');
    } finally {
      wlSavingRef.current = false;
      if (mountedRef.current) setWlSaving(false);
    }
  }, [wlDraft, detailRes, onExpired]);

  if (!detail && detailRes.status === 'loading') {
    return <StatePanel kind="loading" title={`正在加载 ${assetKey} 多所资金费详情…`} />;
  }
  if (!detail) {
    return (
      <StatePanel kind="error" title="无法读取单币详情" detail={detailRes.error?.message ?? '请返回总览重试'}>
        <div className="funding-arb-actions">
          <a className="button secondary" href="#/funding-arb">返回总览</a>
          <button type="button" className="button primary" onClick={() => void detailRes.refresh()}>重试</button>
        </div>
      </StatePanel>
    );
  }

  return (
    <div className="funding-arb-page">
      <header className="funding-arb-header">
        <div className="funding-arb-title-group">
          <div className="funding-arb-title-row">
            <a className="button secondary" href="#/funding-arb">
              <ArrowLeft size={14} aria-hidden="true" />
              返回总览
            </a>
            <h1>{detail.symbol} 跨所资金费详情</h1>
            <span className="funding-arb-badge">{detail.category === 'equity' ? '股票 / ETF' : '加密永续'}</span>
            <span className="funding-arb-badge info">{availableVenues.length} 家在线报价</span>
            {matrix.length > availableVenues.length && <span className="funding-arb-badge">{matrix.length - availableVenues.length} 家暂停</span>}
          </div>
          <p className="funding-arb-subtitle">
            标的键 <span className="mono">{detail.assetKey}</span>
            {' · '}快照更新于 {fmtAge(detail.capturedAt, now)}（{fmtDateTime(detail.capturedAt)}）
          </p>
        </div>
        <div className="funding-arb-actions">
          {pair ? (
            <button
              type="button"
              className="button primary"
              onClick={() => {
                setWlNotice(null);
                setWlError(null);
                setWlDraft(draftFromOpportunity(pair));
              }}
            >
              <Star size={14} aria-hidden="true" />
              {pair.watchedId ? '已在自选 · 另存/编辑' : '加入自选监控'}
            </button>
          ) : null}
          {nativeHref ? (
            <a className="button secondary" href={nativeHref}>
              <ExternalLink size={14} aria-hidden="true" />
              去原生跨所套利
            </a>
          ) : null}
          <button type="button" className="button secondary" onClick={() => void detailRes.refresh()}>
            <RefreshCw size={14} aria-hidden="true" />
            刷新详情
          </button>
        </div>
      </header>

      {wlNotice ? <Callout tone="success">{wlNotice}</Callout> : null}
      {detailRes.error ? (
        <Callout tone="warning">最新一次读取失败（{detailRes.error.message}），当前显示上次快照。</Callout>
      ) : null}

      {wlDraft ? (
        <section className="panel">
          <WatchlistEditor
            draft={wlDraft}
            saving={wlSaving}
            error={wlError}
            onChange={setWlDraft}
            onSave={() => void handleSaveWatchlist()}
            onCancel={() => { setWlDraft(null); setWlError(null); }}
          />
        </section>
      ) : null}

      <section className="panel">
        <div className="funding-arb-detail-bar">
          <label className="funding-arb-field">
            做多腿
            <select
              aria-label="详情做多场所"
              className="funding-arb-select"
              value={activeLong ?? ''}
              onChange={e => pickLeg('long', e.target.value as FundingArbVenueId)}
            >
              {activeLong === null ? <option value="" disabled>请选择做多场所</option> : null}
              {activeLong && !matrix.some(item => item.venue === activeLong) && <option disabled value={activeLong}>{venueLabel(activeLong)}（暂无报价）</option>}
              {matrix.map(({ venue, leg, reason }) => (
                <option key={venue} value={venue} disabled={!leg}>
                  {venueLabel(venue)} ({leg ? fmtAnnPct(leg.annualized) : reason})
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="funding-arb-mini-btn"
            disabled={!canSwap}
            onClick={swapLegs}
            title="互换做多与做空方向"
          >
            <ArrowLeftRight size={13} aria-hidden="true" />
            互换方向
          </button>
          <label className="funding-arb-field">
            做空腿
            <select
              aria-label="详情做空场所"
              className="funding-arb-select"
              value={activeShort ?? ''}
              onChange={e => pickLeg('short', e.target.value as FundingArbVenueId)}
            >
              {activeShort === null ? <option value="" disabled>请选择做空场所</option> : null}
              {activeShort && !matrix.some(item => item.venue === activeShort) && <option disabled value={activeShort}>{venueLabel(activeShort)}（暂无报价）</option>}
              {matrix.filter(item => !isSyntheticSpotVenue(item.venue)).map(({ venue, leg, reason }) => (
                <option key={venue} value={venue} disabled={!leg}>
                  {venueLabel(venue)} ({leg ? fmtAnnPct(leg.annualized) : reason})
                </option>
              ))}
            </select>
          </label>

          <div className="funding-arb-seg" role="group" aria-label="历史曲线时间窗">
            {([24, 72, 168, 720] as const).map(h => (
              <button key={h} type="button" aria-pressed={hours === h} onClick={() => changeDetail({ hours: h })}>
                {h === 24 ? '24h' : h === 72 ? '3d' : h === 168 ? '7d' : '30d'}
              </button>
            ))}
          </div>

          <div className="funding-arb-seg" role="group" aria-label="执行模式">
            <button type="button" aria-pressed={execMode === 'taker'} onClick={() => changeDetail({ execMode: 'taker' })}>Taker</button>
            <button type="button" aria-pressed={execMode === 'maker'} onClick={() => changeDetail({ execMode: 'maker' })}>Maker</button>
          </div>

          <div className="funding-arb-seg" role="group" aria-label="Variational 深度档">
            {(['base', '1k', '100k'] as const).map(tier => (
              <button key={tier} type="button" aria-pressed={varTier === tier} onClick={() => changeDetail({ varTier: tier })}>
                Var {tier === 'base' ? '基础' : tier}
              </button>
            ))}
          </div>

          <div className="funding-arb-seg" role="group" aria-label="回本口径">
            <button type="button" aria-pressed={paybackBasis === 'hist'} onClick={() => changeDetail({ paybackBasis: 'hist' })}>历史均值回本</button>
            <button type="button" aria-pressed={paybackBasis === 'current'} onClick={() => changeDetail({ paybackBasis: 'current' })}>实时费差回本</button>
          </div>
        </div>

        <ScenarioControls
          value={scenario}
          strategyValue={strategyScenario}
          showSpotControls={Boolean(pair?.spotPerp)}
          more={detailScenarioMore}
          onMoreChange={detailScenarioMore => changeDetail({ detailScenarioMore })}
          apply={next => {
            setScenario(scenarioValues(next));
            setStrategyScenario(strategyScenarioValues(next));
          }}
        />
        {pair ? (
          <div className="panel-body">
            <div className="funding-arb-kpi-grid">
              <div className="funding-arb-kpi-card">
                <span className="funding-arb-kpi-label">实时净年化（空 − 多）</span>
                <span className={`funding-arb-kpi-value ${pair.netAnn >= 0 ? 'funding-arb-pos' : 'funding-arb-neg'}`}>
                  {fmtAnnPct(pair.netAnn)}
                </span>
                <span className="funding-arb-kpi-sub">
                  折算 8h {fmtPctDirect(pair.rate8hPct, true, 4)} · 日收 {fmtBps(pair.dailyBps, true)}
                </span>
              </div>
              <div className="funding-arb-kpi-card">
                <span className="funding-arb-kpi-label">净年化历史均值（{detail.window}）· {historySourceLabel(pair)}</span>
                <span className="funding-arb-kpi-value">
                  {fmtAnnPct(pair.historyMeanAnn)}
                </span>
                {pair.historyAsOf != null ? (
                  <span className="funding-arb-kpi-sub">截至 {fmtDateTime(pair.historyAsOf)}</span>
                ) : null}
                <span className="funding-arb-kpi-sub">
                  {pair.stability?.sufficient ? `${stabilitySourceText(pair)} ` : null}
                  {detail.window === '30d' && pair.stability?.source === 'sampled' ? (
                    <span className="funding-arb-badge info">7d采样</span>
                  ) : null}
                  <span className={`funding-arb-badge ${stabilityGradeTone(pair.stability?.grade)}`}>
                    {stabilityLabel(pair)}
                  </span>
                  {pair.stability
                    ? `${pair.stability.stdDiff != null ? ` · σ ${(pair.stability.stdDiff * 100).toFixed(1)}%` : ''} · 同向 ${pair.stability.sameDirPct !== null ? `${pair.stability.sameDirPct.toFixed(0)}%` : '—'} · 翻转 ${pair.stability.flips} 次`
                    : null}
                </span>
              </div>
              <div className="funding-arb-kpi-card">
                <span className="funding-arb-kpi-label">双腿基础成本 · 未加滑点</span>
                <span className="funding-arb-kpi-value">
                  {fmtBps(pair.cost.roundTripBps, false)}
                </span>
                <span className="funding-arb-kpi-sub">
                  回本 {fmtDays(pair.cost.paybackDays)} · {paybackLabel(pair)}
                  {pair.cost.complete ? '' : ` · ${pair.cost.missingNote ?? '部分成本项缺失'}`}
                </span>
              </div>
              <div className="funding-arb-kpi-card">
                <span className="funding-arb-kpi-label">实时开 / 平盘口价差</span>
                <span className="funding-arb-kpi-value">
                  {fmtBps(pair.book.openSpreadBps, true)} / {fmtBps(pair.book.closeSpreadBps, true)}
                </span>
                <span className="funding-arb-kpi-sub">
                  {pair.book.note
                    ?? `多中间价 ${fmtPrice(pair.book.longMid)} · 空中间价 ${fmtPrice(pair.book.shortMid)}`}
                </span>
              </div>
            </div>

            {detail.adlSplitPlan && [detail.adlSplitPlan.longVenue, detail.adlSplitPlan.hlLeg.venue, detail.adlSplitPlan.lighterLeg.venue]
              .every(id => availableVenues.some(venue => venue === id))
              ? <AdlSplitBanner plan={detail.adlSplitPlan} /> : null}

            {detail.betterLeg && availableVenues.includes(detail.betterLeg.targetLongVenue) && availableVenues.includes(detail.betterLeg.targetShortVenue) ? (
              <div className="funding-arb-better-banner">
                <span>
                  <strong>同币种更优腿建议：</strong>
                  多 {venueLabel(detail.betterLeg.targetLongVenue)} / 空 {venueLabel(detail.betterLeg.targetShortVenue)}
                  {' · '}按{BASIS_LABEL[detail.betterLeg.liftBasis]}，年化提升 <strong className="funding-arb-pos">{fmtAnnPct(detail.betterLeg.liftAnn, true)}</strong>
                  {' '}（切换成本 {fmtBps(detail.betterLeg.switchCostBps, false)}，预计 {fmtDays(detail.betterLeg.switchPaybackDays)} 回本）
                </span>
                <button
                  type="button"
                  className="funding-arb-mini-btn active"
                  onClick={() => {
                    setLongVenue(detail.betterLeg!.targetLongVenue);
                    setShortVenue(detail.betterLeg!.targetShortVenue);
                  }}
                >
                  一键切换到推荐组合
                </button>
              </div>
            ) : null}
          </div>
        ) : (
          <TableEmpty>{readFailure || activeLong && !availableVenues.includes(activeLong) || activeShort && !availableVenues.includes(activeShort)
            ? '所选场所行情暂不可用，已暂停套利测算。行情恢复后将自动更新。'
            : '当前标的少于 2 家有效报价场所，无法构成跨所组合。'}</TableEmpty>
        )}
      </section>

      {pair && <Projection detail={detail} row={pair} now={now} native={hasNativeSpread}
        stale={detailRes.status === 'offline' || !!detailRes.error || !detail.capturedAt || now - detail.capturedAt > 90_000 || detail.capturedAt > now + 5_000} />}
      <section className="panel" aria-label="双腿年化与净费差历史走势">
        <div className="panel-heading">
          <h2>
            双腿年化与净费差历史走势（{detail.window} · 本地 {detail.history.stepMinutes} 分钟采样）
          </h2>
          <span className="muted">
            采样点 {detail.history.points.length} 个 · 间隔超 15 分钟自动断线
          </span>
        </div>
        {plotData ? (
          <>
            <div className="funding-arb-legend">
              <span><i className="funding-arb-swatch diff" />净年化费差（空 − 多）</span>
              <span><i className="funding-arb-swatch short" />做空腿 {activeShort ? venueLabel(activeShort) : ''}</span>
              <span><i className="funding-arb-swatch long" />做多腿 {activeLong ? venueLabel(activeLong) : ''}</span>
            </div>
            <div className="funding-arb-plot-box">
              <SvgPlot
                hover={hover}
                rows={plotData.rows}
                hoverRows={plotData.hoverRows}
                xDomain={plotData.xDomain}
                yDomain={plotData.yDomain}
                yTicks={plotData.yTicks}
                yTick={v => `${v.toFixed(0)}%`}
                xTick={xTick}
                layers={HISTORY_LAYERS}
                references={ZERO_REFS}
                margin={PLOT_MARGIN}
                height={268}
                label={`${detail.symbol} 跨所年化资金费率历史走势`}
                tooltip={raw => {
                  const r = raw as FundingArbPlotRow;
                  return (
                    <div className="chart-tip">
                      <strong>{fmtDateTime(r.time)}</strong>
                      <span>净费差：{r.diffPct !== null ? `${r.diffPct > 0 ? '+' : ''}${r.diffPct.toFixed(1)}%` : '—'}</span>
                      <span>做空腿：{r.shortPct !== null ? `${r.shortPct > 0 ? '+' : ''}${r.shortPct.toFixed(1)}%` : '—'}</span>
                      <span>做多腿：{r.longPct !== null ? `${r.longPct > 0 ? '+' : ''}${r.longPct.toFixed(1)}%` : '—'}</span>
                    </div>
                  );
                }}
              />
            </div>
            {detail.tracking && <ReplayCharts tracking={detail.tracking} domain={plotData.xDomain} hover={hover} hours={detail.hours} />}
          </>
        ) : (
          <TableEmpty>
            暂无该组合的本地采样曲线。正在积累同一合约的双腿盘口与费率，未核实的历史不会接入新合约。
          </TableEmpty>
        )}
      </section>

      <section className="panel" aria-label="交易所已结算资金费率核验">
        <div className="panel-heading">
          <h2>交易所已结算资金费率核验（24h / 3d / 7d）</h2>
          {detail.settled ? (
            <span className={`funding-arb-badge ${detail.settled.status === 'ready' ? 'ok' : detail.settled.status === 'partial' ? 'warn' : ''}`}>
              {SETTLED_STATUS_LABEL[detail.settled.status]}
            </span>
          ) : null}
        </div>
        {detail.settled ? (
          <>
            <p className="panel-note">{detail.settled.note}</p>
            <div className="funding-arb-settled-grid">
              <div className="funding-arb-settled-card">
                <h3>
                  <span>净已结算收益（空 − 多）</span>
                </h3>
                <div className="funding-arb-settled-rows">
                  <div>24h：{fmtPctDirect(detail.settled.net24hPct, true, 4)}（年化 {fmtAnnPct(detail.settled.netAnn24h)}）</div>
                  <div>3d：{fmtPctDirect(detail.settled.net3dPct, true, 4)}（年化 {fmtAnnPct(detail.settled.netAnn3d)}）</div>
                  <div>7d：{fmtPctDirect(detail.settled.net7dPct, true, 4)}（年化 {fmtAnnPct(detail.settled.netAnn7d)}）</div>
                </div>
              </div>
              <div className="funding-arb-settled-card">
                <h3>
                  <span>做多腿：{venueLabel(detail.settled.long.venue)}</span>
                  <span className={`funding-arb-badge ${detail.settled.long.status === 'ready' ? 'ok' : 'warn'}`}>
                    {SETTLED_STATUS_LABEL[detail.settled.long.status]}
                  </span>
                </h3>
                <div className="funding-arb-settled-rows">
                  <div>24h：{fmtPctDirect(detail.settled.long.sum24hPct, true, 4)}（{detail.settled.long.count24h} 次）</div>
                  <div>3d：{fmtPctDirect(detail.settled.long.sum3dPct, true, 4)}（{detail.settled.long.count3d} 次）</div>
                  <div>7d：{fmtPctDirect(detail.settled.long.sum7dPct, true, 4)}（{detail.settled.long.count7d} 次）</div>
                </div>
                {detail.settled.long.reason ? <small className="muted">{detail.settled.long.reason}</small> : null}
                {detail.settled.long.asOf != null ? <small className="muted">截至 {fmtDateTime(detail.settled.long.asOf)}</small> : null}
              </div>
              <div className="funding-arb-settled-card">
                <h3>
                  <span>做空腿：{venueLabel(detail.settled.short.venue)}</span>
                  <span className={`funding-arb-badge ${detail.settled.short.status === 'ready' ? 'ok' : 'warn'}`}>
                    {SETTLED_STATUS_LABEL[detail.settled.short.status]}
                  </span>
                </h3>
                <div className="funding-arb-settled-rows">
                  <div>24h：{fmtPctDirect(detail.settled.short.sum24hPct, true, 4)}（{detail.settled.short.count24h} 次）</div>
                  <div>3d：{fmtPctDirect(detail.settled.short.sum3dPct, true, 4)}（{detail.settled.short.count3d} 次）</div>
                  <div>7d：{fmtPctDirect(detail.settled.short.sum7dPct, true, 4)}（{detail.settled.short.count7d} 次）</div>
                </div>
                {detail.settled.short.reason ? <small className="muted">{detail.settled.short.reason}</small> : null}
                {detail.settled.short.asOf != null ? <small className="muted">截至 {fmtDateTime(detail.settled.short.asOf)}</small> : null}
              </div>
            </div>
          </>
        ) : (
          <TableEmpty>当前组合暂无可核验的已结算记录。</TableEmpty>
        )}
      </section>

      <section className="panel" aria-label="12 所横向对比矩阵">
        <div className="panel-heading">
          <h2>全场所横向对比矩阵（点击快速切换做多 / 做空腿）</h2>
          <span className="muted">按年化资金费率从低到高排列{matrix.length > availableVenues.length ? ' · 灰色场所暂停参与套利测算' : ''}</span>
        </div>
        {matrix.length === 0 ? (
          <TableEmpty>当前没有可用报价。</TableEmpty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>场所</th>
                  <th>合约 / 计价</th>
                  <th>年化费率</th>
                  <th>单期 / 周期</th>
                  <th>下次结算</th>
                  <th>Bid / Ask</th>
                  <th>盘口点差</th>
                  <th>Taker 费率</th>
                  <th>24h 量 / OI</th>
                  <th>选择腿</th>
                </tr>
              </thead>
              <tbody>
                {matrix.map(({ leg, venue, contractSymbol, quoteCurrency, reason }) => {
                  if (!leg) return (
                    <tr key={venue} className="funding-arb-matrix-paused" aria-disabled="true">
                      <td><div className="funding-arb-cell-stack">
                        <strong>{venueLabel(venue)}</strong>
                        <span className="funding-arb-cell-sub">{reason}</span>
                      </div></td>
                      <td className="mono"><div className="funding-arb-cell-stack">
                        <span>{contractSymbol}</span><span className="funding-arb-cell-sub">{quoteCurrency}</span>
                      </div></td>
                      {Array.from({ length: 7 }, (_, i) => <td key={i} className="num">—</td>)}
                      <td><div className="funding-arb-row-actions">
                        <button type="button" className="funding-arb-mini-btn" disabled>{venue === activeLong ? '当前做多' : '设为做多'}</button>
                        {!isSyntheticSpotVenue(venue) && <button type="button" className="funding-arb-mini-btn" disabled>{venue === activeShort ? '当前做空' : '设为做空'}</button>}
                      </div></td>
                    </tr>
                  );
                  const isLong = leg.venue === activeLong;
                  const isShort = leg.venue === activeShort;
                  const rowCls = isLong ? 'funding-arb-matrix-row-long' : isShort ? 'funding-arb-matrix-row-short' : '';
                  return (
                    <tr key={leg.venue} className={rowCls}>
                      <td>
                        <div className="funding-arb-cell-stack">
                          <strong>{leg.venueName}</strong>
                          <span className="funding-arb-cell-sub">
                            {leg.kind.toUpperCase()}
                            {leg.marketStatus === 'closed' ? ' · 休市' : ''}
                            {leg.scaled ? ' · 倍率' : ''}
                          </span>
                        </div>
                      </td>
                      <td className="mono">
                        <div className="funding-arb-cell-stack">
                          <span>{leg.contractSymbol}</span>
                          <span className="funding-arb-cell-sub">{leg.quoteCurrency}</span>
                        </div>
                      </td>
                      <td className={`num ${leg.annualized >= 0 ? 'funding-arb-pos' : 'funding-arb-neg'}`}>
                        <strong>{fmtAnnPct(leg.annualized)}</strong>
                      </td>
                      <td className="num">
                        <div className="funding-arb-cell-stack">
                          <span>{leg.rate !== null ? fmtPctDirect(leg.rate * 100, true, 4) : '—'}</span>
                          <span className="funding-arb-cell-sub">{fmtInterval(leg.intervalHours)}</span>
                        </div>
                      </td>
                      <td className="num">{fmtCountdown(leg.nextFundingAt, now)}</td>
                      <td className="num">
                        <div className="funding-arb-cell-stack">
                          <span>{fmtPrice(leg.bid)} / {fmtPrice(leg.ask)}</span>
                          <span className="funding-arb-cell-sub">Mark {fmtPrice(leg.mark)}</span>
                        </div>
                      </td>
                      <td className="num">
                        <div className="funding-arb-cell-stack">
                          <span>{fmtBps(leg.spreadBps, false)}</span>
                          {(leg.spread1kBps !== null || leg.spread100kBps !== null) ? (
                            <span className="funding-arb-cell-sub">
                              1k {fmtBps(leg.spread1kBps, false)} · 100k {fmtBps(leg.spread100kBps, false)}
                            </span>
                          ) : null}
                        </div>
                      </td>
                      <td className="num">{fmtBps(leg.takerFeeBps, false)}</td>
                      <td className="num">
                        <div className="funding-arb-cell-stack">
                          <span>{fmtCompactUsd(leg.volume24hUsd)}</span>
                          <span className="funding-arb-cell-sub">OI {fmtCompactUsd(leg.openInterestUsd)}</span>
                        </div>
                      </td>
                      <td>
                        <div className="funding-arb-row-actions">
                          <button
                            type="button"
                            className={`funding-arb-mini-btn${isLong ? ' active' : ''}`}
                            onClick={() => pickLeg('long', leg.venue)}
                          >
                            {isLong ? '当前做多' : '设为做多'}
                          </button>
                          {!isSyntheticSpotVenue(leg.venue) ? (
                            <button
                              type="button"
                              className={`funding-arb-mini-btn${isShort ? ' accent' : ''}`}
                              onClick={() => pickLeg('short', leg.venue)}
                            >
                              {isShort ? '当前做空' : '设为做空'}
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
