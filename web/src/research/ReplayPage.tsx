import './replay.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, ChevronDown, Download, GitCompare, History, Play, RefreshCw } from 'lucide-react';
import type {
  ReplayDatasetInfo,
  ReplayDatasetsResponse,
  ReplayReport,
  ReplayRunsResponse,
  ReplayRunSummary,
  ReplayStrategyId,
} from '../../../src/replay/types.ts';
import { api, ApiError } from '../api.ts';
import { stamp } from '../labels.ts';
import { Callout, StatePanel } from '../StateViews.tsx';
import { SvgPlot } from '../svg-plot.tsx';
import {
  buildComparisonRows,
  buildEquityPlotModel,
  buildRunRequest,
  createDraftFromDataset,
  EXIT_REASON_LABELS,
  formatBytes,
  formatDurationMs,
  formatReplayPrice,
  formatSignedPct,
  formatSignedUsd,
  REJECTION_LABELS,
  replayExportUrl,
  shortHash,
  STRATEGY_LABELS,
  type EquityPlotRow,
  type ReplayFormDraft,
} from './replay-model.ts';

const errText = (error: unknown): string => error instanceof Error ? error.message : String(error);

function triggerBlobDownload(filename: string, mimeType: string, content: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

function isCrossLocalDay(domain: readonly [number, number]): boolean {
  const start = new Date(domain[0]);
  const end = new Date(domain[1]);
  return domain[1] - domain[0] >= 86_400_000
    || start.getFullYear() !== end.getFullYear()
    || start.getMonth() !== end.getMonth()
    || start.getDate() !== end.getDate();
}

function formatReplayAxisTick(ts: number, crossDay: boolean): string {
  const d = new Date(ts);
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return crossDay ? `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${hhmm}` : hhmm;
}

export function ReplayPage({ onExpired }: { onExpired: () => void }) {
  const [datasets, setDatasets] = useState<readonly ReplayDatasetInfo[]>([]);
  const [recordingsError, setRecordingsError] = useState<string | null>(null);
  const [runs, setRuns] = useState<readonly ReplayRunSummary[]>([]);
  const [storeError, setStoreError] = useState<string | null>(null);
  const [draft, setDraft] = useState<ReplayFormDraft | null>(null);
  const [activeReport, setActiveReport] = useState<ReplayReport | null>(null);
  const [baselineReport, setBaselineReport] = useState<ReplayReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [exporting, setExporting] = useState<'csv' | 'json' | null>(null);
  const [loadingRunId, setLoadingRunId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const runningLock = useRef(false);
  const exportLock = useRef(false);
  const loadingRunLock = useRef(false);
  const catalogSeqRef = useRef(0);
  const exportControllerRef = useRef<AbortController | null>(null);
  const openRunControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      exportControllerRef.current?.abort();
      exportControllerRef.current = null;
      openRunControllerRef.current?.abort();
      openRunControllerRef.current = null;
    };
  }, []);

  const loadCatalog = useCallback(async (keepDraft = false) => {
    const seq = ++catalogSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [dsRes, runsRes] = await Promise.all([
        api<ReplayDatasetsResponse>('/api/replay/datasets'),
        api<ReplayRunsResponse>('/api/replay/runs?limit=30'),
      ]);
      if (!mountedRef.current || catalogSeqRef.current !== seq) return;
      setDatasets(dsRes.datasets);
      setRecordingsError(dsRes.recordingsError);
      setRuns(runsRes.runs);
      setStoreError(runsRes.storeError);
      if (!keepDraft && dsRes.datasets.length > 0) {
        setDraft(prev => prev ?? createDraftFromDataset(dsRes.datasets[0]!));
      }
      if (!keepDraft && runsRes.runs.length > 0) {
        const latestId = runsRes.runs[0]!.id;
        const latest = await api<ReplayReport>(`/api/replay/runs/${encodeURIComponent(latestId)}`).catch(() => null);
        if (mountedRef.current && catalogSeqRef.current === seq && latest) {
          setActiveReport(prev => prev ?? latest);
        }
      }
    } catch (failure) {
      if (!mountedRef.current || catalogSeqRef.current !== seq) return;
      if (failure instanceof ApiError && failure.status === 401) {
        onExpired();
        return;
      }
      setError(errText(failure));
    } finally {
      if (mountedRef.current && catalogSeqRef.current === seq) setLoading(false);
    }
  }, [onExpired]);

  useEffect(() => {
    void loadCatalog(false);
  }, [loadCatalog]);

  const selectedDataset = useMemo(
    () => datasets.find(d => d.id === draft?.datasetId) ?? datasets[0] ?? null,
    [datasets, draft?.datasetId],
  );

  const builtinDatasets = useMemo(() => datasets.filter(d => d.kind === 'builtin'), [datasets]);
  const fileDatasets = useMemo(() => datasets.filter(d => d.kind === 'file'), [datasets]);

  const onDatasetChange = (datasetId: string) => {
    const found = datasets.find(d => d.id === datasetId);
    if (found) {
      setDraft(createDraftFromDataset(found));
      setNotice(null);
      setError(null);
    }
  };

  const onStrategyChange = (strategy: ReplayStrategyId) => {
    if (!selectedDataset) return;
    setDraft(prev => prev ? { ...prev, strategy } : createDraftFromDataset(selectedDataset, strategy));
    setNotice(null);
    setError(null);
  };

  const updateField = <K extends keyof ReplayFormDraft>(key: K, value: ReplayFormDraft[K]) => {
    setDraft(prev => prev ? { ...prev, [key]: value } : prev);
  };

  const handleRun = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!draft || runningLock.current) return;
    const built = buildRunRequest(draft);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    runningLock.current = true;
    const runSeq = ++catalogSeqRef.current;
    setRunning(true);
    setLoading(false);
    setError(null);
    setNotice(null);
    try {
      const report = await api<ReplayReport>('/api/replay/run', {
        body: built.payload,
        timeoutMs: 25_000,
      });
      if (!mountedRef.current) return;
      setActiveReport(report);
      setNotice(`离线回放完成（编号 ${report.id}，耗时 ${report.elapsedMs} ms，共处理 ${report.stats.processedEvents} 条事件）。`);
      const runsRes = await api<ReplayRunsResponse>('/api/replay/runs?limit=30').catch(() => null);
      if (mountedRef.current && catalogSeqRef.current === runSeq && runsRes) {
        setRuns(runsRes.runs);
        setStoreError(runsRes.storeError);
      }
    } catch (failure) {
      if (!mountedRef.current) return;
      if (failure instanceof ApiError && failure.status === 401) {
        onExpired();
        return;
      }
      setError(errText(failure));
    } finally {
      runningLock.current = false;
      if (mountedRef.current) setRunning(false);
    }
  };

  const handleExport = async (format: 'csv' | 'json') => {
    if (!activeReport || exportLock.current) return;
    exportLock.current = true;
    setExporting(format);
    setError(null);
    const controller = new AbortController();
    exportControllerRef.current = controller;
    const timer = setTimeout(() => {
      controller.abort(new DOMException('回放报告导出超时（超过 30 秒），请稍后重试', 'TimeoutError'));
    }, 30_000);
    try {
      const url = replayExportUrl(activeReport.id, format);
      const res = await fetch(url, { credentials: 'same-origin', signal: controller.signal });
      if (!res.ok) {
        if (res.status === 401) {
          if (mountedRef.current) onExpired();
          return;
        }
        const body = await res.json().catch(() => null) as { message?: unknown } | null;
        controller.signal.throwIfAborted();
        throw new Error(typeof body?.message === 'string' && body.message ? body.message : `导出失败（HTTP ${res.status}）`);
      }
      const text = await res.text();
      controller.signal.throwIfAborted();
      if (!mountedRef.current) return;
      const mime = format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8';
      triggerBlobDownload(`replay-${activeReport.id}.${format}`, mime, text);
      setNotice(`已导出回放报告 #${activeReport.id}（${format.toUpperCase()}）。`);
    } catch (failure) {
      if (!mountedRef.current) return;
      const reason = controller.signal.aborted && controller.signal.reason instanceof Error
        ? controller.signal.reason
        : failure;
      setError(errText(reason));
    } finally {
      clearTimeout(timer);
      if (exportControllerRef.current === controller) exportControllerRef.current = null;
      exportLock.current = false;
      if (mountedRef.current) setExporting(null);
    }
  };

  const openSavedRun = async (id: string, target: 'active' | 'baseline') => {
    if (loadingRunLock.current) return;
    loadingRunLock.current = true;
    openRunControllerRef.current?.abort();
    const controller = new AbortController();
    openRunControllerRef.current = controller;
    setLoadingRunId(id);
    setError(null);
    try {
      const report = await api<ReplayReport>(`/api/replay/runs/${encodeURIComponent(id)}`, { signal: controller.signal });
      if (!mountedRef.current || controller.signal.aborted) return;
      if (target === 'active') {
        setActiveReport(report);
        if (baselineReport?.id === report.id) setBaselineReport(null);
      } else {
        setBaselineReport(report);
      }
    } catch (failure) {
      if (!mountedRef.current || controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) {
        onExpired();
        return;
      }
      setError(errText(failure));
    } finally {
      if (openRunControllerRef.current === controller) openRunControllerRef.current = null;
      loadingRunLock.current = false;
      if (mountedRef.current) setLoadingRunId(null);
    }
  };

  const plotModel = useMemo(
    () => (activeReport ? buildEquityPlotModel(activeReport, baselineReport) : null),
    [activeReport, baselineReport],
  );

  const xTick = useMemo(() => {
    const crossDay = plotModel ? isCrossLocalDay(plotModel.xDomain) : false;
    return (ts: number) => formatReplayAxisTick(ts, crossDay);
  }, [plotModel]);

  const comparisonRows = useMemo(
    () => (activeReport && baselineReport && activeReport.id !== baselineReport.id
      ? buildComparisonRows(activeReport, baselineReport)
      : null),
    [activeReport, baselineReport],
  );

  const rejectionList = useMemo(() => {
    if (!activeReport) return [];
    return Object.entries(activeReport.stats.rejectionsByReason)
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1]);
  }, [activeReport]);

  if (loading && !draft) {
    return <StatePanel kind="loading" title="正在加载离线回放数据集与历史记录…" />;
  }

  return <div className="replay-page" data-replay-page>
    <header className="wb-heading">
      <div>
        <h1>历史回放与多策略模拟</h1>
        <p>100% 离线确定性事件驱动回放 · 统一 tp-rec-v1 录制格式 · 严禁触碰实盘接口与外网</p>
      </div>
      <div className="wb-toolbar">
        <button type="button" className="button secondary" disabled={loading || running} onClick={() => void loadCatalog(true)}>
          <RefreshCw size={14} aria-hidden="true" />刷新列表
        </button>
      </div>
    </header>

    {error ? <Callout tone="error">{error}</Callout> : null}
    {notice ? <Callout tone="info">{notice}</Callout> : null}
    {recordingsError ? <Callout tone="warning">本地录制扫描提示：{recordingsError}</Callout> : null}
    {storeError ? <Callout tone="warning">回放记录库降级为内存缓存：{storeError}</Callout> : null}

    {draft ? <section className="panel" aria-label="回放参数配置">
      <div className="panel-heading">
        <h2><Play size={15} aria-hidden="true" />回放参数与场景配置</h2>
        <span className="replay-badge info">离线模拟 · 确定性时钟</span>
      </div>

      {selectedDataset ? <div className="replay-dataset-meta" data-replay-dataset-meta>
        <span>格式：<strong className="mono">{selectedDataset.format}</strong></span>
        <span>事件数：<strong className="mono">{selectedDataset.eventCount ?? '—'}</strong></span>
        <span>大小：<strong className="mono">{formatBytes(selectedDataset.sizeBytes)}</strong></span>
        <span>标的：<strong className="mono">{selectedDataset.instruments.map(i => `${i.venue}:${i.symbol}`).join(' / ') || '—'}</strong></span>
        {selectedDataset.startTs && selectedDataset.endTs ? (
          <span>区间：{stamp(selectedDataset.startTs)} → {stamp(selectedDataset.endTs)}</span>
        ) : null}
      </div> : null}

      <form onSubmit={handleRun} noValidate data-replay-form>
        <div className="replay-form-grid">
          <div className="replay-form-section-title">数据集与策略</div>

          <label className="replay-field span-2" htmlFor="replay-dataset">
            历史数据集（内置基准或 recordings 目录）
            <select id="replay-dataset" data-replay-dataset value={draft.datasetId} onChange={e => onDatasetChange(e.target.value)}>
              {builtinDatasets.length > 0 ? <optgroup label="内置基准场景（无需录盘即可演练）">
                {builtinDatasets.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
              </optgroup> : null}
              {fileDatasets.length > 0 ? <optgroup label="本地录制文件（recordings/）">
                {fileDatasets.map(item => <option key={item.id} value={item.id}>{item.id} — {item.title}</option>)}
              </optgroup> : null}
            </select>
          </label>

          <label className="replay-field span-2" htmlFor="replay-strategy">
            策略适配器
            <select id="replay-strategy" data-replay-strategy value={draft.strategy} onChange={e => onStrategyChange(e.target.value as ReplayStrategyId)}>
              <option value="dual-leg">{STRATEGY_LABELS['dual-leg']}</option>
              <option value="native-spread">{STRATEGY_LABELS['native-spread']}</option>
            </select>
          </label>

          <div className="replay-form-section-title">核心资金与策略阈值</div>

          <label className="replay-field" htmlFor="replay-capital">
            初始资金 (USD)
            <input id="replay-capital" type="number" step="any" min="100" max="10000000" value={draft.initialCapitalUsd} onChange={e => updateField('initialCapitalUsd', e.target.value)} />
          </label>
          <label className="replay-field" htmlFor="replay-taker-fee">
            Taker 手续费 (bps)
            <input id="replay-taker-fee" type="number" step="any" min="0" max="100" value={draft.takerFeeBps} onChange={e => updateField('takerFeeBps', e.target.value)} />
          </label>

          {draft.strategy === 'dual-leg' ? <>
            <label className="replay-field" htmlFor="replay-spread-mode">
              价差口径
              <select id="replay-spread-mode" value={draft.spreadMode} onChange={e => updateField('spreadMode', e.target.value as 'absolute' | 'bps')}>
                <option value="absolute">绝对价差（如原油 USDT/桶）</option>
                <option value="bps">相对基点（bps）</option>
              </select>
            </label>
            <label className="replay-field" htmlFor="replay-direction">
              交易方向
              <select id="replay-direction" value={draft.direction} onChange={e => updateField('direction', e.target.value as 'both' | 'short-spread' | 'long-spread')}>
                <option value="both">双向均值回归</option>
                <option value="short-spread">仅做空价差（卖 A 买 B）</option>
                <option value="long-spread">仅做多价差（买 A 卖 B）</option>
              </select>
            </label>
            <label className="replay-field" htmlFor="replay-anchor">
              中枢价差
              <input id="replay-anchor" type="number" step="any" value={draft.anchorSpread} onChange={e => updateField('anchorSpread', e.target.value)} />
            </label>
            <label className="replay-field" htmlFor="replay-open-th">
              开仓阈值
              <input id="replay-open-th" type="number" step="any" value={draft.openThreshold} onChange={e => updateField('openThreshold', e.target.value)} />
            </label>
            <label className="replay-field" htmlFor="replay-close-th">
              平仓阈值
              <input id="replay-close-th" type="number" step="any" value={draft.closeThreshold} onChange={e => updateField('closeThreshold', e.target.value)} />
            </label>
            <label className="replay-field" htmlFor="replay-dual-notional">
              单笔名义额 (USD)
              <input id="replay-dual-notional" type="number" step="any" min="10" value={draft.dualOrderNotionalUsd} onChange={e => updateField('dualOrderNotionalUsd', e.target.value)} />
            </label>
          </> : <>
            <label className="replay-field" htmlFor="replay-ns-symbol">
              合约代码
              <input id="replay-ns-symbol" type="text" value={draft.nativeSymbol} onChange={e => updateField('nativeSymbol', e.target.value)} />
            </label>
            <label className="replay-field" htmlFor="replay-ns-long">
              做多交易所
              <input id="replay-ns-long" type="text" value={draft.longVenue} onChange={e => updateField('longVenue', e.target.value)} />
            </label>
            <label className="replay-field" htmlFor="replay-ns-short">
              做空交易所
              <input id="replay-ns-short" type="text" value={draft.shortVenue} onChange={e => updateField('shortVenue', e.target.value)} />
            </label>
            <label className="replay-field" htmlFor="replay-ns-open">
              开仓价差 (bps)
              <input id="replay-ns-open" type="number" step="any" value={draft.openSpreadBps} onChange={e => updateField('openSpreadBps', e.target.value)} />
            </label>
            <label className="replay-field" htmlFor="replay-ns-close">
              回归平仓价差 (bps)
              <input id="replay-ns-close" type="number" step="any" value={draft.closeSpreadBps} onChange={e => updateField('closeSpreadBps', e.target.value)} />
            </label>
            <label className="replay-field" htmlFor="replay-ns-notional">
              单笔名义额 (USD)
              <input id="replay-ns-notional" type="number" step="any" min="10" value={draft.nativeOrderNotionalUsd} onChange={e => updateField('nativeOrderNotionalUsd', e.target.value)} />
            </label>
          </>}
        </div>

        <details className="replay-adv-details" data-replay-advanced>
          <summary className="replay-adv-summary">
            <span>高级撮合、滑点、腿映射与风控护栏（{draft.strategy === 'dual-leg' ? '14' : '12'} 项低频参数）</span>
            <span className="replay-adv-meta mono">
              延迟 {draft.latencyMs}ms · Maker {draft.makerFeeBps}bps · 滑点 {draft.slippageBps}bps · 过期 {draft.maxQuoteAgeMs}ms
            </span>
            <ChevronDown size={14} className="replay-adv-caret" aria-hidden="true" />
          </summary>
          <div className="replay-form-grid replay-adv-grid">
            <div className="replay-form-section-title">撮合延迟、滑点与盘口时效</div>
            <label className="replay-field" htmlFor="replay-latency">
              执行延迟 (ms)
              <input id="replay-latency" type="number" step="any" min="0" max="10000" value={draft.latencyMs} onChange={e => updateField('latencyMs', e.target.value)} />
            </label>
            <label className="replay-field" htmlFor="replay-maker-fee">
              Maker 手续费 (bps)
              <input id="replay-maker-fee" type="number" step="any" min="0" max="100" value={draft.makerFeeBps} onChange={e => updateField('makerFeeBps', e.target.value)} />
            </label>
            <label className="replay-field" htmlFor="replay-slippage">
              附加滑点 (bps)
              <input id="replay-slippage" type="number" step="any" min="0" max="200" value={draft.slippageBps} onChange={e => updateField('slippageBps', e.target.value)} />
            </label>
            <label className="replay-field" htmlFor="replay-max-age">
              盘口过期上限 (ms)
              <input id="replay-max-age" type="number" step="any" min="100" max="120000" value={draft.maxQuoteAgeMs} onChange={e => updateField('maxQuoteAgeMs', e.target.value)} />
            </label>
            <label className="replay-field" htmlFor="replay-max-skew">
              跨腿同窗上限 (ms)
              <input id="replay-max-skew" type="number" step="any" min="50" max="30000" value={draft.maxWindowSkewMs} onChange={e => updateField('maxWindowSkewMs', e.target.value)} />
            </label>

            {draft.strategy === 'dual-leg' ? <>
              <div className="replay-form-section-title">双腿标的映射与持仓风控（dual-leg）</div>
              <label className="replay-field" htmlFor="replay-lega-venue">
                A 腿交易所
                <input id="replay-lega-venue" type="text" value={draft.legAVenue} onChange={e => updateField('legAVenue', e.target.value)} />
              </label>
              <label className="replay-field" htmlFor="replay-lega-sym">
                A 腿合约
                <input id="replay-lega-sym" type="text" value={draft.legASymbol} onChange={e => updateField('legASymbol', e.target.value)} />
              </label>
              <label className="replay-field" htmlFor="replay-legb-venue">
                B 腿交易所
                <input id="replay-legb-venue" type="text" value={draft.legBVenue} onChange={e => updateField('legBVenue', e.target.value)} />
              </label>
              <label className="replay-field" htmlFor="replay-legb-sym">
                B 腿合约
                <input id="replay-legb-sym" type="text" value={draft.legBSymbol} onChange={e => updateField('legBSymbol', e.target.value)} />
              </label>
              <label className="replay-field" htmlFor="replay-dual-maxpos">
                最大持仓名义额 (USD)
                <input id="replay-dual-maxpos" type="number" step="any" min="10" value={draft.dualMaxPositionUsd} onChange={e => updateField('dualMaxPositionUsd', e.target.value)} />
              </label>
              <label className="replay-field" htmlFor="replay-dual-minhold">
                最小持仓时间 (ms)
                <input id="replay-dual-minhold" type="number" step="any" min="0" value={draft.dualMinHoldMs} onChange={e => updateField('dualMinHoldMs', e.target.value)} />
              </label>
              <label className="replay-field" htmlFor="replay-dual-cooldown">
                冷却时间 (ms)
                <input id="replay-dual-cooldown" type="number" step="any" min="0" value={draft.dualCooldownMs} onChange={e => updateField('dualCooldownMs', e.target.value)} />
              </label>
              <label className="replay-field" htmlFor="replay-dual-stoploss">
                止损线 (bps, 0 关闭)
                <input id="replay-dual-stoploss" type="number" step="any" min="0" value={draft.dualStopLossBps} onChange={e => updateField('dualStopLossBps', e.target.value)} />
              </label>
              <label className="replay-checkbox" htmlFor="replay-maker-lead">
                <input id="replay-maker-lead" type="checkbox" checked={draft.useMakerLead} onChange={e => updateField('useMakerLead', e.target.checked)} />
                A 腿按 Maker 费率结算
              </label>
            </> : <>
              <div className="replay-form-section-title">跨所持仓风控与分批控制（native-spread）</div>
              <label className="replay-field" htmlFor="replay-ns-stop">
                止损线 (bps)
                <input id="replay-ns-stop" type="number" step="any" min="0" value={draft.nativeStopLossBps} onChange={e => updateField('nativeStopLossBps', e.target.value)} />
              </label>
              <label className="replay-field" htmlFor="replay-ns-maxpos">
                最大持仓名义额 (USD)
                <input id="replay-ns-maxpos" type="number" step="any" min="10" value={draft.nativeMaxPositionUsd} onChange={e => updateField('nativeMaxPositionUsd', e.target.value)} />
              </label>
              <label className="replay-field" htmlFor="replay-ns-hedge-delay">
                对冲腿额外延迟 (ms)
                <input id="replay-ns-hedge-delay" type="number" step="any" min="0" max="10000" value={draft.hedgeDelayMs} onChange={e => updateField('hedgeDelayMs', e.target.value)} />
              </label>
              <label className="replay-field" htmlFor="replay-ns-minhold">
                最小持仓时间 (ms)
                <input id="replay-ns-minhold" type="number" step="any" min="0" value={draft.nativeMinHoldMs} onChange={e => updateField('nativeMinHoldMs', e.target.value)} />
              </label>
              <label className="replay-field" htmlFor="replay-ns-cooldown">
                冷却时间 (ms)
                <input id="replay-ns-cooldown" type="number" step="any" min="0" value={draft.nativeCooldownMs} onChange={e => updateField('nativeCooldownMs', e.target.value)} />
              </label>
              <label className="replay-field" htmlFor="replay-ns-sustained">
                持续触发窗口 (ms, 0 即时)
                <input id="replay-ns-sustained" type="number" step="any" min="0" value={draft.sustainedMs} onChange={e => updateField('sustainedMs', e.target.value)} />
              </label>
              <label className="replay-field" htmlFor="replay-ns-batches">
                分批数（校验 L227 余单）
                <input id="replay-ns-batches" type="number" step="any" min="1" max="10" value={draft.maxBatches} onChange={e => updateField('maxBatches', e.target.value)} />
              </label>
            </>}
          </div>
        </details>

        <div className="replay-form-footer">
          <span className="replay-form-hint">{selectedDataset?.description ?? '选择内置场景或本地录制后点击运行'}</span>
          <button type="submit" className="button primary" data-replay-run disabled={running}>
            <Play size={14} aria-hidden="true" />{running ? '正在离线回放…' : '运行离线回放'}
          </button>
        </div>
      </form>
    </section> : null}

    {activeReport ? <div className="replay-report-stack" data-replay-report>
      <section className="panel" aria-label="回放绩效摘要">
        <div className="panel-heading">
          <h2><Activity size={15} aria-hidden="true" />回放报告 #{activeReport.id}</h2>
          <div className="replay-actions">
            <span className={`replay-badge ${activeReport.status === 'completed' ? 'ok' : 'warn'}`}>
              {activeReport.status === 'completed' ? '已完成' : '触达上限中止'}
            </span>
            <button type="button" className="button secondary" disabled={exporting !== null} data-replay-export="csv" onClick={() => void handleExport('csv')}>
              <Download size={14} aria-hidden="true" />{exporting === 'csv' ? '导出中…' : '导出 CSV'}
            </button>
            <button type="button" className="button secondary" disabled={exporting !== null} data-replay-export="json" onClick={() => void handleExport('json')}>
              <Download size={14} aria-hidden="true" />{exporting === 'json' ? '导出中…' : '导出 JSON'}
            </button>
          </div>
        </div>
        <div className="replay-dataset-meta">
          <span>数据集：<strong>{activeReport.datasetTitle}</strong></span>
          <span>策略：<strong className="mono">{activeReport.strategy}</strong></span>
          <span>输入指纹：<code className="mono" title={activeReport.inputHash}>{shortHash(activeReport.inputHash)}</code></span>
          <span>执行时间：{stamp(activeReport.createdAt)}（{activeReport.elapsedMs} ms）</span>
          {activeReport.abortReason ? <span className="err">{activeReport.abortReason}</span> : null}
        </div>
      </section>

      <div className="replay-kpi-grid" data-replay-kpis>
        <div className="replay-kpi">
          <span>净盈亏 / 收益率</span>
          <strong className={activeReport.stats.netPnlUsd > 0 ? 'pos' : activeReport.stats.netPnlUsd < 0 ? 'neg' : ''}>
            {formatSignedUsd(activeReport.stats.netPnlUsd)}
          </strong>
          <small>收益率 {formatSignedPct(activeReport.stats.returnPct)}（初始 ${activeReport.execution.initialCapitalUsd.toFixed(0)}）</small>
        </div>
        <div className="replay-kpi">
          <span>毛利与交易成本</span>
          <strong>{formatSignedUsd(activeReport.stats.grossPnlUsd)}</strong>
          <small>手续费 ${activeReport.stats.feeUsd.toFixed(2)} · 滑点 {formatSignedUsd(activeReport.stats.slippageUsd)}</small>
        </div>
        <div className="replay-kpi">
          <span>成交笔数与胜率</span>
          <strong>{activeReport.stats.tradeCount} 笔</strong>
          <small>胜率 {activeReport.stats.winRate.toFixed(1)}%（盈 {activeReport.stats.winCount} / 亏 {activeReport.stats.lossCount}）</small>
        </div>
        <div className="replay-kpi">
          <span>最大回撤</span>
          <strong className={activeReport.stats.maxDrawdownPct > 2 ? 'neg' : ''}>
            {activeReport.stats.maxDrawdownPct.toFixed(2)}%
          </strong>
          <small>回撤额 ${activeReport.stats.maxDrawdownUsd.toFixed(2)}</small>
        </div>
        <div className="replay-kpi">
          <span>夏普比率 / 盈亏比</span>
          <strong>{activeReport.stats.sharpeRatio === null ? '—' : activeReport.stats.sharpeRatio.toFixed(2)}</strong>
          <small>盈亏比 {activeReport.stats.profitFactor === null ? '—' : activeReport.stats.profitFactor.toFixed(2)}</small>
        </div>
        <div className="replay-kpi">
          <span>平均持仓时长</span>
          <strong>{formatDurationMs(activeReport.stats.avgHoldMs)}</strong>
          <small>延迟 {activeReport.execution.latencyMs}ms · 过期线 {activeReport.execution.maxQuoteAgeMs}ms</small>
        </div>
        <div className="replay-kpi">
          <span>事件处理统计</span>
          <strong>{activeReport.stats.processedEvents} / {activeReport.stats.totalEvents}</strong>
          <small>坏行 {activeReport.stats.malformedLines} · 重复 {activeReport.stats.duplicateDropped} · 乱序 {activeReport.stats.outOfOrderDropped}</small>
        </div>
        <div className="replay-kpi">
          <span>风控拒单次数</span>
          <strong>{activeReport.stats.totalRejections}</strong>
          <small>{rejectionList.length > 0 ? `主要：${REJECTION_LABELS[rejectionList[0]![0]] ?? rejectionList[0]![0]}` : '无拒单拦截'}</small>
        </div>
      </div>

      {comparisonRows && baselineReport ? <section className="panel" aria-label="历史运行对比" data-replay-compare>
        <div className="panel-heading">
          <h2><GitCompare size={15} aria-hidden="true" />参数对比：当前 #{activeReport.id} vs 基线 #{baselineReport.id}</h2>
          <button type="button" className="button secondary" onClick={() => setBaselineReport(null)}>清除对比</button>
        </div>
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>指标</th>
                <th className="num">当前 (#{activeReport.id})</th>
                <th className="num">基线 (#{baselineReport.id})</th>
                <th className="num">差值 (当前 − 基线)</th>
              </tr>
            </thead>
            <tbody>
              {comparisonRows.map(row => <tr key={row.label}>
                <td>{row.label}</td>
                <td className="num">{row.primaryText}</td>
                <td className="num">{row.baselineText}</td>
                <td className={`num replay-delta ${row.tone}`}>{row.deltaText}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </section> : null}

      <section className="panel" aria-label="权益曲线" data-replay-chart>
        <div className="panel-heading">
          <h2>降采样权益曲线（SVG）</h2>
          <div className="chart-legend">
            <span><i className="swatch long" aria-hidden="true" />当前回放权益</span>
            {plotModel?.hasBaselineOverlay ? <span><i className="swatch short" aria-hidden="true" />对比基线 #{baselineReport?.id}</span> : null}
          </div>
        </div>
        <div className="replay-chart-box">
          {plotModel ? <div className="replay-chart-frame">
            <SvgPlot
              rows={plotModel.rows}
              xDomain={plotModel.xDomain}
              yDomain={plotModel.yDomain}
              yTicks={plotModel.yTicks}
              yTick={v => `$${v.toFixed(0)}`}
              xTick={xTick}
              layers={plotModel.layers}
              references={[{ y: activeReport.execution.initialCapitalUsd, color: 'var(--surface-5)', dash: '4 4' }]}
              margin={{ top: 12, right: 64, bottom: 28 }}
              label="离线回放权益曲线"
              height={240}
              tooltip={row => {
                const pt = row as EquityPlotRow;
                return <div className="chart-tip">
                  <strong>{stamp(pt.time)}</strong>
                  {pt.equity !== null ? <span>权益：${pt.equity.toFixed(2)}</span> : null}
                  {pt.realizedPnlUsd !== null ? <span>已实现：{formatSignedUsd(pt.realizedPnlUsd)}</span> : null}
                  {pt.drawdownPct !== null ? <span>回撤：{pt.drawdownPct.toFixed(2)}%</span> : null}
                  {pt.baselineEquity !== null ? <span>基线：${pt.baselineEquity.toFixed(2)}</span> : null}
                </div>;
              }}
            />
          </div> : <div className="table-empty">暂无权益曲线采样点</div>}
        </div>
      </section>

      <section className="panel" aria-label="拒单原因统计" data-replay-rejections>
        <div className="panel-heading">
          <h2>风控与执行拒单统计</h2>
          <span className="muted">共 {activeReport.stats.totalRejections} 次拦截</span>
        </div>
        {rejectionList.length > 0 ? <div className="replay-rejection-grid">
          {rejectionList.map(([code, count]) => <div className="replay-rejection-chip" key={code}>
            <code className="mono">{code}</code>
            <span>{REJECTION_LABELS[code] ?? code}</span>
            <strong>{count}</strong>
          </div>)}
        </div> : <div className="table-empty">本次回放未触发任何盘口过期、跨窗、步长或深度拒单</div>}
      </section>

      <section className="panel" aria-label="模拟成交明细" data-replay-trades>
        <div className="panel-heading">
          <h2>成交明细</h2>
          <span className="muted">
            {activeReport.stats.tradeCount > activeReport.trades.length
              ? `展示前 ${activeReport.trades.length} / 共 ${activeReport.stats.tradeCount} 笔闭环成交`
              : `展示 ${activeReport.trades.length} 笔闭环成交`}
          </span>
        </div>
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th className="num">#</th>
                <th>方向</th>
                <th className="num">开仓时间</th>
                <th className="num">持仓</th>
                <th className="num">A 腿（开 → 平 / 量）</th>
                <th className="num">B 腿（开 → 平 / 量）</th>
                <th className="num">名义额</th>
                <th className="num">毛利</th>
                <th className="num">手续费</th>
                <th className="num">滑点</th>
                <th className="num">净利</th>
                <th>退出原因</th>
              </tr>
            </thead>
            <tbody>
              {activeReport.trades.length === 0 ? (
                <tr><td colSpan={12} className="table-empty">当前参数下未产生闭环成交，可尝试放宽开仓阈值或切换内置基准场景</td></tr>
              ) : activeReport.trades.map(t => <tr key={t.id}>
                <td className="num">{t.id}</td>
                <td><span className={`replay-badge ${t.direction === 'long-spread' ? 'info' : 'warn'}`}>{t.direction === 'long-spread' ? '做多价差' : '做空价差'}</span></td>
                <td className="num">{stamp(t.openTs)}</td>
                <td className="num">{formatDurationMs(t.holdMs)}</td>
                <td className="num"><div className="replay-leg-cell"><span>{t.legA.symbol} {t.legA.side} {t.legA.qty}</span><small>{t.legA.venue} · {t.legA.qty === '0' ? '未成交' : `${formatReplayPrice(t.legA.openPrice)} → ${formatReplayPrice(t.legA.closePrice)}`}</small></div></td>
                <td className="num"><div className="replay-leg-cell"><span>{t.legB.symbol} {t.legB.side} {t.legB.qty}</span><small>{t.legB.venue} · {t.legB.qty === '0' ? '未成交' : `${formatReplayPrice(t.legB.openPrice)} → ${formatReplayPrice(t.legB.closePrice)}`}</small></div></td>
                <td className="num">${t.notionalUsd.toFixed(2)}</td>
                <td className="num">{formatSignedUsd(t.grossPnlUsd)}</td>
                <td className="num">${t.feeUsd.toFixed(2)}</td>
                <td className="num">{formatSignedUsd(t.slippageUsd)}</td>
                <td className={`num ${t.netPnlUsd > 0 ? 'ok' : t.netPnlUsd < 0 ? 'err' : ''}`}>{formatSignedUsd(t.netPnlUsd)}</td>
                <td>{t.partialFill && <div>{t.partialFill.phase === 'open' ? '单腿开仓' : '部分平仓'} · {t.partialFill.filledLeg === 'legA' ? 'A' : 'B'} 已成交</div>}{EXIT_REASON_LABELS[t.exitReason] ?? t.exitReason}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </section>
    </div> : <StatePanel kind="empty" title="尚未运行离线回放" detail="在上方选择内置基准场景或本地录制文件，配置延迟、费率与策略阈值后点击「运行离线回放」。" />}

    <section className="panel" aria-label="历史回放记录" data-replay-history>
      <div className="panel-heading">
        <h2><History size={15} aria-hidden="true" />历史运行记录（replay-sim.sqlite）</h2>
        <span className="muted">共 {runs.length} 条记录，点击可查看或加入参数对比</span>
      </div>
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th className="num">编号</th>
              <th className="num">时间</th>
              <th>数据集</th>
              <th>策略</th>
              <th className="num">成交</th>
              <th className="num">胜率</th>
              <th className="num">净盈亏</th>
              <th className="num">最大回撤</th>
              <th className="num">夏普</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {runs.length === 0 ? (
              <tr><td colSpan={10} className="table-empty">暂无历史回放记录</td></tr>
            ) : runs.map(item => {
              const isSelected = activeReport?.id === item.id;
              const isCompared = baselineReport?.id === item.id;
              return <tr key={item.id} className={isSelected ? 'replay-row-selected' : isCompared ? 'replay-row-compared' : undefined}>
                <td className="num">{item.id}</td>
                <td className="num">{stamp(item.createdAt)}</td>
                <td>{item.datasetTitle}</td>
                <td className="mono">{item.strategy}</td>
                <td className="num">{item.tradeCount}</td>
                <td className="num">{item.winRate.toFixed(1)}%</td>
                <td className={`num ${item.netPnlUsd > 0 ? 'ok' : item.netPnlUsd < 0 ? 'err' : ''}`}>{formatSignedUsd(item.netPnlUsd)}</td>
                <td className="num">{item.maxDrawdownPct.toFixed(2)}%</td>
                <td className="num">{item.sharpeRatio === null ? '—' : item.sharpeRatio.toFixed(2)}</td>
                <td>
                  <div className="replay-run-actions">
                    <button type="button" className="button secondary" disabled={loadingRunId === item.id || isSelected} title={isSelected ? '当前正在展示该回放报告' : undefined} onClick={() => void openSavedRun(item.id, 'active')}>
                      {isSelected ? '当前' : '查看'}
                    </button>
                    <button type="button" className="button secondary" disabled={loadingRunId === item.id || isSelected || isCompared} title={isSelected ? '当前展示报告不能与自身对比' : isCompared ? '该记录已设为对比基线' : undefined} onClick={() => void openSavedRun(item.id, 'baseline')}>
                      {isCompared ? '基线中' : '对比'}
                    </button>
                  </div>
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
    </section>
  </div>;
}
