import { useEffect, useState } from 'react';
import { DEFAULT_REBALANCE_CONFIG, formatPairLabel, REBALANCE_LIMITS, VENUE_SHORT_NAME } from '../../../src/crossex/pair.ts';
import type { PairConfig, RebalanceConfig, State } from '../../../src/crossex/types.ts';
import { stamp } from '../labels.ts';
import { Callout } from '../StateViews.tsx';
import { num } from './crossex-form.ts';
import type { CrossExVM } from './use-crossex.ts';

const ACTION_LABEL = {
  none: '无需调整',
  add: '加仓对齐',
  reduce: '减仓对齐',
  trim_anchor: '减锚腿对齐（避开降档）',
} as const;

export function CrossExRebalanceCard({
  vm,
  state,
  pair,
}: {
  vm: CrossExVM;
  state: State;
  pair: PairConfig;
}) {
  const reb = state.rebalance;
  const metrics = reb?.metrics ?? null;
  const cfg: RebalanceConfig = reb?.config ?? DEFAULT_REBALANCE_CONFIG;
  const [draftMode, setDraftMode] = useState<RebalanceConfig['mode']>(cfg.mode);
  const [intervalMin, setIntervalMin] = useState(String(cfg.intervalMin));
  const [minDriftPct, setMinDriftPct] = useState(String(cfg.minDriftPct));
  const [minDeltaUsd, setMinDeltaUsd] = useState(String(cfg.minDeltaUsd));
  const [slippageBps, setSlippageBps] = useState(String(cfg.slippageBps));
  const [tierGuard, setTierGuard] = useState<RebalanceConfig['tierGuard']>(cfg.tierGuard);

  useEffect(() => {
    setDraftMode(cfg.mode);
    setIntervalMin(String(cfg.intervalMin));
    setMinDriftPct(String(cfg.minDriftPct));
    setMinDeltaUsd(String(cfg.minDeltaUsd));
    setSlippageBps(String(cfg.slippageBps));
    setTierGuard(cfg.tierGuard);
  }, [cfg.mode, cfg.intervalMin, cfg.minDriftPct, cfg.minDeltaUsd, cfg.slippageBps, cfg.tierGuard]);

  const preview = vm.rebalancePreview;
  const remaining = preview ? Math.min(30, Math.ceil((preview.expiresAt - vm.now) / 1000)) : 0;
  const disabled = vm.busy || vm.unavailable || !state.configured || vm.busyJob || Boolean(reb?.pending);
  const clamp = (val: number, lim: { min: number; max: number }, fallback: number, integer = false) => {
    const n = Number.isFinite(val) ? val : fallback;
    const bounded = Math.max(lim.min, Math.min(lim.max, n));
    return integer ? Math.round(bounded) : bounded;
  };

  function saveConfig(enabled: boolean) {
    void vm.saveRebalanceConfig({
      enabled,
      mode: draftMode,
      windowStartBeforeCloseMin: cfg.windowStartBeforeCloseMin,
      windowEndBeforeCloseMin: cfg.windowEndBeforeCloseMin,
      intervalMin: clamp(Number(intervalMin), REBALANCE_LIMITS.intervalMin, DEFAULT_REBALANCE_CONFIG.intervalMin, true),
      minDriftPct: clamp(Number(minDriftPct), REBALANCE_LIMITS.minDriftPct, DEFAULT_REBALANCE_CONFIG.minDriftPct),
      minDeltaUsd: clamp(Number(minDeltaUsd), REBALANCE_LIMITS.minDeltaUsd, DEFAULT_REBALANCE_CONFIG.minDeltaUsd),
      forceDeltaUsd: cfg.forceDeltaUsd,
      slippageBps: clamp(Number(slippageBps), REBALANCE_LIMITS.slippageBps, DEFAULT_REBALANCE_CONFIG.slippageBps),
      tierGuard,
    }, pair);
  }

  return <div className="cx-rebalance">
    <div className="cx-rebalance-head">
      <div>
        <b>自动 / 一键调仓 · {formatPairLabel(pair)}</b>
        <small className="cx-cell-note">
          {cfg.enabled
            ? `已开启：${cfg.mode === 'close' ? '美股收盘前窗口（含半日市 13:00 ET）' : `每 ${cfg.intervalMin} 分钟`} · 偏离 ≥ ${cfg.minDriftPct}% 且 ≥ $${cfg.minDeltaUsd}`
            : '当前关闭，可随时点「一键立即对齐」或打开开关自动对齐'}
        </small>
      </div>
      <div className="cx-rebalance-actions">
        <label className="cx-switch">
          <input
            type="checkbox"
            checked={cfg.enabled}
            disabled={vm.busy || vm.unavailable || !state.configured}
            onChange={e => saveConfig(e.target.checked)}
          />
          <span>{cfg.mode === 'close' ? '收盘自动调仓' : '定时自动调仓'}</span>
        </label>
        <button
          type="button"
          className="button primary"
          disabled={disabled}
          onClick={() => void vm.getRebalancePreview(pair)}
        >
          一键立即对齐
        </button>
      </div>
    </div>

    {metrics && <div className="cx-rebalance-grid">
      <div className="cx-metric">
        <span>{pair.ratioMode === 'qty' ? '等股比 / 目标' : '当前名义比 / 目标'}</span>
        <strong>{pair.ratioMode === 'qty' ? `1:${num(pair.ratio, 2)} 等股` : `${metrics.currentRatio ? `1:${num(metrics.currentRatio, 2)}` : '—'} / 1:${num(pair.ratio, 2)}`}</strong>
        <small>腿A ${num(metrics.legANotionalUsd, 0)} · 腿B ${num(metrics.legBNotionalUsd, 0)}</small>
      </div>
      <div className="cx-metric">
        <span>偏离度</span>
        <strong className={metrics.needsRebalance ? 'cx-warn' : 'cx-up'}>
          {metrics.driftPct ? `${num(metrics.driftPct, 2)}%` : '—'}
        </strong>
        <small>{metrics.needsRebalance ? `偏离 ${num(metrics.deltaBUsd, 0)} USD` : '在安全死区内'}</small>
      </div>
      <div className="cx-metric">
        <span>建议操作</span>
        <strong>{ACTION_LABEL[metrics.action]}</strong>
        <small>
          {metrics.orderQty && metrics.targetSymbol
            ? `${VENUE_SHORT_NAME[metrics.targetLeg === 'legA' ? pair.legA.venue : pair.legB.venue]} ${metrics.orderSide === 'BUY' ? '买' : '卖'} ${metrics.orderQty} 股${metrics.reduceOnly ? '（只减）' : ''}`
            : (metrics.blockedReason ?? '当前无需下单')}
        </small>
      </div>
      <div className="cx-metric">
        <span>降档红线余量</span>
        <strong className={metrics.cappedByRisk ? 'cx-warn' : undefined}>
          {metrics.tierHeadroomUsd ? `$${num(metrics.tierHeadroomUsd, 0)}` : '—'}
        </strong>
        <small>{metrics.isEarlyClose ? '今日半日市 13:00 ET 收盘' : `下次收盘 ${stamp(metrics.nextCloseUtcMs)}`}</small>
      </div>
    </div>}

    {metrics?.cappedReason && <Callout tone="warning">{metrics.cappedReason}</Callout>}
    {reb?.pending && <Callout tone={reb.pending.conflict ? 'error' : 'warning'}>
      <div className="cx-line">
        <span>调仓委托待核对：{reb.pending.symbol} {reb.pending.side === 'BUY' ? '买' : '卖'} {reb.pending.qty} 股（原号 {reb.pending.clientOrderId}）。系统不会重复发单。</span>
        <button type="button" className="button secondary" disabled={vm.busy || vm.unavailable} onClick={() => void vm.reconcileRebalance()}>核对调仓委托</button>
      </div>
    </Callout>}
    {reb?.lastResult && <small className="muted">
      最近调仓（{stamp(reb.lastResult.at)}{reb.lastResult.auto ? ' · 自动' : ' · 手动'}）：{reb.lastResult.message}
    </small>}

    {preview && <div className="cx-preview">
      <b>调仓预览 · {remaining > 0 ? `剩余 ${remaining} 秒` : '已失效，请重新预览'}</b>
      {preview.metrics.needsRebalance && preview.metrics.orderQty && preview.metrics.targetSymbol ? (
        <p>
          {ACTION_LABEL[preview.metrics.action]}：{preview.metrics.targetSymbol}{' '}
          {preview.metrics.orderSide === 'BUY' ? '买入' : '卖出'} {preview.metrics.orderQty} 股
          {preview.metrics.reduceOnly ? '（只减）' : '（开仓）'} · 限价 IOC {preview.metrics.limitPrice}
          （约 ${num(preview.metrics.estimatedNotionalUsd, 0)}，偏离 {num(preview.metrics.driftPct, 2)}%）
        </p>
      ) : (
        <p>{preview.metrics.blockedReason ?? preview.metrics.cappedReason ?? '当前偏离度在死区内，无需调仓'}</p>
      )}
      <div className="toolbar">
        <button type="button" className="button secondary" disabled={vm.busy} onClick={vm.clearRebalancePreview}>取消</button>
        <button
          type="button"
          className="button danger"
          disabled={vm.busy || vm.unavailable || remaining <= 0 || !preview.metrics.needsRebalance || !preview.metrics.orderQty}
          onClick={() => void vm.executeRebalance()}
        >
          确认立即调仓
        </button>
      </div>
    </div>}

    <details className="cx-advanced">
      <summary>调仓规则设置（收盘窗口 / 偏离阈值 / 超档保护）</summary>
      <div className="cx-rebalance-cfg">
        <label>触发模式
          <select value={draftMode} onChange={e => setDraftMode(e.target.value as RebalanceConfig['mode'])}>
            <option value="close">美股收盘前（自动含半日市）</option>
            <option value="interval">按固定间隔</option>
          </select>
        </label>
        {draftMode === 'interval' ? (
          <label>间隔（分钟）<input inputMode="numeric" maxLength={4} value={intervalMin} onChange={e => setIntervalMin(e.target.value)} /></label>
        ) : (
          <label>超档保护
            <select value={tierGuard} onChange={e => setTierGuard(e.target.value as RebalanceConfig['tierGuard'])}>
              <option value="cap">安全封顶不越档（推荐）</option>
              <option value="trim_anchor">反向减锚腿对齐</option>
            </select>
          </label>
        )}
        <label>最小偏离 (%)<input inputMode="decimal" maxLength={8} value={minDriftPct} onChange={e => setMinDriftPct(e.target.value)} /></label>
        <label>最小调仓 (USD)<input inputMode="decimal" maxLength={12} value={minDeltaUsd} onChange={e => setMinDeltaUsd(e.target.value)} /></label>
        <label>IOC 滑点 (bp)<input inputMode="decimal" maxLength={8} value={slippageBps} onChange={e => setSlippageBps(e.target.value)} /></label>
        {draftMode === 'interval' && (
          <label>超档保护
            <select value={tierGuard} onChange={e => setTierGuard(e.target.value as RebalanceConfig['tierGuard'])}>
              <option value="cap">安全封顶不越档（推荐）</option>
              <option value="trim_anchor">反向减锚腿对齐</option>
            </select>
          </label>
        )}
        <button type="button" className="button secondary" disabled={vm.busy || vm.unavailable || !state.configured} onClick={() => saveConfig(cfg.enabled)}>
          保存规则
        </button>
      </div>
    </details>
  </div>;
}
