// Apyx 独立监控页（#/apyx，docs/apyx.md）：
// 聚焦 apxUSD / apyUSD 相对官方 Capped CR 与金库净值的脱锚比率、Curve 两池深度滑点、
// Morpho Blue 0% 闪电贷额度与核心借贷池利用率/利率，以及 STRC 永续对照与休市参考锚。
import { ChevronDown, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApyxHistoryRange, ApyxHistoryView, ApyxSnapshotView, CurvePoolMetrics } from '../../src/apyx/model.ts';
import { APYX_CONTRACTS } from '../../src/apyx/contracts.ts';
import type { ApyxRefreshResult } from '../../src/apyx/feed.ts';
import { api, ApiError } from './api.ts';
import { ApyxCharts } from './ApyxCharts.tsx';
import {
  APYX_HISTORY_PATH,
  APYX_HISTORY_POLL_MS,
  APYX_POLL_MS,
  APYX_READ_TIMEOUT_MS,
  APYX_REFRESH_PATH,
  APYX_SNAPSHOT_PATH,
  fmtAge,
  fmtBps,
  fmtCompactAmount,
  fmtCompactUsd,
  fmtDateTime,
  fmtFractionPct,
  fmtPct100,
  fmtRatio,
  fmtShortAddr,
  fmtSignedFractionPct,
  fmtSignedPct,
  fmtUsdPrice,
  parseApyxHistory,
  parseApyxSnapshot,
  venueDisplayName,
  zoneMeta,
  type ApyxChartTab,
} from './apyx-form.ts';
import { clock } from './labels.ts';
import { StatePanel, TableEmpty } from './StateViews.tsx';
import { useLiveResource } from './use-live-resource.ts';

function CurvePoolCard({ pool }: { pool: CurvePoolMetrics }) {
  const quoteLow = pool.quoteSharePct !== null && pool.quoteSharePct < 15;
  const quoteWarn = !quoteLow && pool.quoteSharePct !== null && pool.quoteSharePct < 25;
  return <div className="apyx-subcard">
    <div className="apyx-subcard-head">
      <div>
        <h3>{pool.name}</h3>
        <span className="apyx-mono-sub">{fmtShortAddr(pool.address)}</span>
      </div>
      <div className="apyx-pill-row">
        {!pool.coinsVerified ? <span className="apyx-pill err">币种校验未通过</span> : null}
        {pool.tvlUsd !== null ? <span className="apyx-pill muted">TVL {fmtCompactUsd(pool.tvlUsd)}</span> : null}
        {pool.quoteSharePct !== null ? (
          <span className={`apyx-pill ${quoteLow ? 'err' : quoteWarn ? 'warn' : 'ok'}`}>
            {pool.quoteSymbol} 占比 {fmtPct100(pool.quoteSharePct, 1)}
          </span>
        ) : null}
      </div>
    </div>

    <dl className="apyx-mini-kv">
      <div><dt>{pool.baseSymbol} 余额</dt><dd className="num">{fmtCompactAmount(pool.baseBalance)}</dd></div>
      <div><dt>{pool.quoteSymbol} 余额</dt><dd className="num">{fmtCompactAmount(pool.quoteBalance)}</dd></div>
      <div><dt>1k 买 / 卖价</dt><dd className="num">{fmtRatio(pool.spotBuyPrice)} / {fmtRatio(pool.spotSellPrice)}</dd></div>
      <div><dt>1k 中间价 / 点差</dt><dd className="num">{fmtRatio(pool.spotMidPrice)} · {fmtBps(pool.spotSpreadBps)}</dd></div>
    </dl>

    <div className="table-wrap">
      <table className="data apyx-table apyx-tier-table">
        <thead>
          <tr>
            <th>档位数量</th>
            <th className="num">买 {pool.baseSymbol}（投 {pool.quoteSymbol}）</th>
            <th className="num">买滑点</th>
            <th className="num">卖 {pool.baseSymbol}（换 {pool.quoteSymbol}）</th>
            <th className="num">卖滑点</th>
          </tr>
        </thead>
        <tbody>
          {pool.tiers.length === 0 ? (
            <tr><td colSpan={5}><TableEmpty>暂无分档深度报价</TableEmpty></td></tr>
          ) : pool.tiers.map(tier => (
            <tr key={tier.amount}>
              <td className="num">{fmtCompactAmount(tier.amount)}</td>
              <td className="num">
                {tier.buyAvailable ? fmtRatio(tier.buyEffPrice) : <span className="apyx-pill warn">不可用</span>}
              </td>
              <td className={`num${(tier.buySlippageBps ?? 0) >= 100 ? ' apyx-num-warn' : ''}`}>
                {tier.buyAvailable ? fmtBps(tier.buySlippageBps) : '—'}
              </td>
              <td className="num">
                {tier.sellAvailable ? fmtRatio(tier.sellEffPrice) : <span className="apyx-pill warn">不可用</span>}
              </td>
              <td className={`num${(tier.sellSlippageBps ?? 0) >= 100 ? ' apyx-num-warn' : ''}`}>
                {tier.sellAvailable ? fmtBps(tier.sellSlippageBps) : '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </div>;
}

export function ApyxPage({ onExpired }: { onExpired: () => void }) {
  const [range, setRange] = useState<ApyxHistoryRange>('7d');
  const [chartTab, setChartTab] = useState<ApyxChartTab>('ratios');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);

  useEffect(() => () => {
    refreshAbortRef.current?.abort();
  }, []);

  const live = useLiveResource<ApyxSnapshotView>(APYX_SNAPSHOT_PATH, {
    intervalMs: APYX_POLL_MS,
    timeoutMs: APYX_READ_TIMEOUT_MS,
    parse: parseApyxSnapshot,
    onExpired,
  });

  const histLive = useLiveResource<ApyxHistoryView>(`${APYX_HISTORY_PATH}?range=${range}`, {
    intervalMs: APYX_HISTORY_POLL_MS,
    timeoutMs: APYX_READ_TIMEOUT_MS,
    parse: parseApyxHistory,
    onExpired,
  });

  const handleRefresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshNote(null);
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    try {
      const res = await api<ApyxRefreshResult>(APYX_REFRESH_PATH, { body: {}, timeoutMs: 25_000, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (res?.snapshot) {
        live.commit(parseApyxSnapshot(res.snapshot));
      } else {
        await live.refresh();
      }
      void histLive.refresh();
      if (res && res.refreshed === false) {
        const secs = Math.max(1, Math.ceil(res.cooldownRemainingMs / 1_000));
        setRefreshNote(`手动刷新冷却中，${secs} 秒后可再次强制采集（已返回最新快照）`);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setRefreshNote(error instanceof Error ? `手动刷新失败：${error.message}` : '手动刷新失败');
    } finally {
      if (refreshAbortRef.current === controller) {
        refreshAbortRef.current = null;
        setRefreshing(false);
      }
    }
  }, [refreshing, live, histLive, onExpired]);

  if (!live.data) {
    if (live.status === 'error' || live.status === 'offline') {
      return <StatePanel kind="error" title="无法读取 Apyx 监控数据" detail={live.error?.message ?? '网络离线'}>
        <button type="button" className="button secondary" onClick={() => void live.refresh()}>重试</button>
      </StatePanel>;
    }
    return <StatePanel kind="loading" title="正在读取 Apyx 链上与 Morpho 状态…" />;
  }

  const snap = live.data;
  const now = Date.now();
  const zone = zoneMeta(snap.ratios.zone);
  const maxMorphoUtil = snap.morpho.markets.reduce<number | null>(
    (acc, m) => (m.utilization !== null && (acc === null || m.utilization > acc) ? m.utilization : acc),
    null,
  );
  const morphoHasFallback = snap.morpho.markets.some(m => m.source === 'onchain_fallback');

  return <section className="panel apyx-panel" aria-label="Apyx 监控" data-apyx>
    <div className="section-head apyx-head">
      <div>
        <h2>Apyx 监控（apxUSD · apyUSD · Morpho）</h2>
        <p className="apyx-subtitle">
          主锚为以太坊链上 Accountable × Chainlink 封顶抵押率（Capped CR），<code>STRC/100</code> 与休市估算仅作对照参考。
        </p>
      </div>
      <div className="apyx-head-right">
        <div className="apyx-health-strip" role="status" aria-label="数据源状态">
          <span className={`apyx-pill ${snap.sources.rpc.ok && !snap.stale ? 'ok' : 'err'}`}>
            ETH RPC {snap.blockNumber ? `#${snap.blockNumber}` : '未就绪'}
          </span>
          <span className={`apyx-pill ${snap.protocol.cappedCr === null ? 'muted' : snap.protocol.cappedCrOffHours ? 'warn' : 'ok'}`}>
            预言机 {snap.protocol.cappedCr === null ? '无数据' : snap.protocol.cappedCrOffHours ? '美股休市' : '活跃'}
          </span>
          <span className={`apyx-pill ${snap.sources.morpho.ok ? (morphoHasFallback ? 'warn' : 'ok') : 'err'}`}>
            Morpho {snap.sources.morpho.ok ? (morphoHasFallback ? '链上兜底' : '正常') : '异常'}
          </span>
          <span className={`apyx-pill ${snap.sources.strc.ok ? 'ok' : snap.sources.strc.error ? 'err' : 'muted'}`}>
            STRC {snap.sources.strc.ok
              ? (snap.strc.source === 'monitor' ? '复用监控' : snap.strc.source === 'binance_public' ? 'Binance 公开' : '正常')
              : (snap.sources.strc.error ? '异常' : '未接入')}
          </span>
          <span className={`apyx-pill ${snap.storage.degraded ? 'warn' : snap.storage.persisted ? 'ok' : 'muted'}`}>
            历史库 {snap.storage.degraded ? '内存降级' : snap.storage.persisted ? 'SQLite' : '内存中'}
          </span>
        </div>
        <button
          type="button"
          className="button secondary apyx-refresh-btn"
          disabled={refreshing}
          onClick={() => void handleRefresh()}
        >
          <RefreshCw size={14} className={refreshing ? 'spin' : undefined} aria-hidden="true" />
          <span>{refreshing ? '采集中…' : '立即刷新'}</span>
        </button>
      </div>
    </div>

    {live.error ? <p className="panel-note err">页面轮询失败：{live.error.message}（停留在 {clock(live.receivedAt)}）</p> : null}
    {refreshNote ? <p className="panel-note">{refreshNote}</p> : null}
    {snap.stale ? <p className="panel-note err">链上快照已过期（最近成功：{fmtAge(snap.sources.rpc.at, now)}），请核查 RPC 状态或稍后重试。</p> : null}
    {snap.sources.rpc.error ? <p className="panel-note err">ETH RPC 异常：{snap.sources.rpc.error}</p> : null}
    {snap.sources.morpho.error ? <p className="panel-note">Morpho 提示：{snap.sources.morpho.error}</p> : null}
    {snap.sources.strc.error ? <p className="panel-note">STRC 对照提示：{snap.sources.strc.error}</p> : null}
    {snap.storage.degraded && snap.storage.error ? <p className="panel-note err">{snap.storage.error}</p> : null}
    {snap.protocol.cappedCrOffHours ? (
      <p className="panel-note">
        Chainlink Capped CR 距上次更新已 {fmtAge(snap.protocol.cappedCrUpdatedAt, now)}（通常为美股休市/周末暂停喂价）。
        {snap.protocol.estimatedLiveCr !== null
          ? ` 按 STRC 永续现价与经验 β=${snap.protocol.estimatedLiveBeta.toFixed(2)} 推算休市参考锚为 ${fmtRatio(snap.protocol.estimatedLiveCr)}（对应比率 ${fmtRatio(snap.ratios.apxToEstimatedCr)}，不覆盖官方 CR）。`
          : ' 暂缺新鲜 STRC 永续价格，休市参考锚未计算。'}
      </p>
    ) : null}

    <div className="apyx-kpis">
      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>apxUSD / Capped CR</span>
          <span className={`apyx-pill ${zone.tone}`}>{zone.label}</span>
        </div>
        <strong className="num">{fmtRatio(snap.ratios.apxToCr)}</strong>
        <small>
          相对官方 CR {fmtSignedPct(snap.ratios.apxToCrDiscountPct)} · 距 128d 中位 {fmtSignedPct(snap.ratios.reversionToMedianPct)}
        </small>
      </div>

      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>apxUSD 现货 / 链上 CR</span>
          <span className="apyx-kpi-tag">点差 {fmtBps(snap.curves.apxUsdc.spotSpreadBps)}</span>
        </div>
        <strong className="num">{fmtUsdPrice(snap.curves.apxUsdc.spotMidPrice)} / {fmtRatio(snap.protocol.cappedCr)}</strong>
        <small>
          CR 更新 {fmtAge(snap.protocol.cappedCrUpdatedAt, now)} · 轮询 {Math.round(snap.pollIntervalMs / 1000)}s
        </small>
      </div>

      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>apyUSD / 金库净值</span>
          <span className="apyx-kpi-tag">隐含 {fmtUsdPrice(snap.ratios.apyImpliedUsd)}</span>
        </div>
        <strong className="num">{fmtRatio(snap.ratios.apyToVault)}</strong>
        <small>
          金库折价 {fmtSignedPct(snap.ratios.apyToVaultDiscountPct)} · 相对官方净值 {fmtRatio(snap.ratios.apyToOfficialNav)} ({fmtSignedPct(snap.ratios.apyToOfficialNavDiscountPct)})
        </small>
      </div>

      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>Morpho 0% 闪电贷上限</span>
          {maxMorphoUtil !== null ? (
            <span className={`apyx-pill ${maxMorphoUtil >= 0.9 ? 'err' : maxMorphoUtil >= 0.85 ? 'warn' : 'ok'}`}>
              峰值利用 {fmtFractionPct(maxMorphoUtil, 1)}
            </span>
          ) : null}
        </div>
        <strong className="num">{fmtCompactAmount(snap.morpho.flashLoanCaps.apyUsd)} apyUSD</strong>
        <small>
          约 {fmtCompactUsd(snap.morpho.flashLoanCaps.apyUsdValueUsd)} · apxUSD {fmtCompactAmount(snap.morpho.flashLoanCaps.apxUsd)} · USDC {fmtCompactAmount(snap.morpho.flashLoanCaps.usdc)}
        </small>
      </div>
    </div>

    <div className="apyx-body">
      <ApyxCharts
        history={histLive.data}
        loading={histLive.status === 'loading'}
        error={histLive.error ? histLive.error.message : null}
        range={range}
        tab={chartTab}
        onRangeChange={setRange}
        onTabChange={setChartTab}
      />

      <div className="apyx-grid-2">
        <section className="apyx-card" aria-label="协议与预言机参数">
          <div className="apyx-card-head">
            <h3>协议发行与链上预言机</h3>
            <span className="apyx-mono-sub">区块更新 {fmtDateTime(snap.blockTimestamp)}</span>
          </div>
          <dl className="apyx-kv-grid">
            <div><dt>apxUSD 总供给</dt><dd className="num">{fmtCompactAmount(snap.protocol.apxTotalSupply)}</dd></div>
            <div><dt>apyUSD 总供给</dt><dd className="num">{fmtCompactAmount(snap.protocol.apyTotalSupply)}</dd></div>
            <div><dt>金库锁定 apxUSD</dt><dd className="num">{fmtCompactAmount(snap.protocol.apyTotalAssetsInApx)} ({fmtPct100(snap.protocol.stakedSharePct, 1)})</dd></div>
            <div><dt>ERC-4626 兑换率</dt><dd className="num">1 apyUSD = {fmtRatio(snap.protocol.apyVaultRate)} apxUSD</dd></div>
            <div><dt>Chainlink Capped CR</dt><dd className="num">{fmtRatio(snap.protocol.cappedCr, 6)}（{fmtAge(snap.protocol.cappedCrUpdatedAt, now)}）</dd></div>
            <div><dt>理论 apyUSD 官方净值</dt><dd className="num">{fmtUsdPrice(snap.protocol.apyOfficialNavUsd)}</dd></div>
            <div><dt>Chainlink STRC / USD</dt><dd className="num">{fmtUsdPrice(snap.protocol.strcOracleUsd, 2)}（{fmtAge(snap.protocol.strcOracleUpdatedAt, now)}）</dd></div>
            <div>
              <dt>休市参考估算 CR（β={snap.protocol.estimatedLiveBeta.toFixed(2)}）</dt>
              <dd className="num">{snap.protocol.estimatedLiveCr !== null ? fmtRatio(snap.protocol.estimatedLiveCr, 6) : '仅休市且有永续价时显示'}</dd>
            </div>
          </dl>
        </section>

        <section className="apyx-card" aria-label="脱锚比率矩阵">
          <div className="apyx-card-head">
            <h3>核心脱锚比率与 128 天参考带</h3>
            <span className={`apyx-pill ${zone.tone}`}>{zone.label}</span>
          </div>
          <div className="table-wrap">
            <table className="data apyx-table">
              <thead>
                <tr>
                  <th>比率指标</th>
                  <th className="num">当前比值</th>
                  <th className="num">偏离 / 折溢价</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td><strong>apxUSD / Capped CR</strong><small className="apyx-cell-sub">核心脱锚主锚</small></td>
                  <td className="num"><strong>{fmtRatio(snap.ratios.apxToCr)}</strong></td>
                  <td className={`num${(snap.ratios.apxToCrDiscountPct ?? 0) <= -6 ? ' apyx-num-err' : (snap.ratios.apxToCrDiscountPct ?? 0) <= -2.25 ? ' apyx-num-warn' : ''}`}>
                    {fmtSignedPct(snap.ratios.apxToCrDiscountPct)}
                  </td>
                </tr>
                <tr>
                  <td>apxUSD / 休市估算锚<small className="apyx-cell-sub">美股休市参考（不覆盖主锚）</small></td>
                  <td className="num">{fmtRatio(snap.ratios.apxToEstimatedCr)}</td>
                  <td className="num">{fmtSignedPct(snap.ratios.apxToEstimatedCrDiscountPct)}</td>
                </tr>
                <tr>
                  <td>apyUSD / 金库净值<small className="apyx-cell-sub">反映 20 天解锁冷却折价</small></td>
                  <td className="num">{fmtRatio(snap.ratios.apyToVault)}</td>
                  <td className="num">{fmtSignedPct(snap.ratios.apyToVaultDiscountPct)}</td>
                </tr>
                <tr>
                  <td>apyUSD 隐含价 / 官方净值<small className="apyx-cell-sub">两层脱锚叠加（CR × 金库）</small></td>
                  <td className="num">{fmtRatio(snap.ratios.apyToOfficialNav)}</td>
                  <td className="num">{fmtSignedPct(snap.ratios.apyToOfficialNavDiscountPct)}</td>
                </tr>
                <tr>
                  <td>apxUSD / (STRC 永续 ÷ 100)<small className="apyx-cell-sub">仅作对照，非协议锚定对象</small></td>
                  <td className="num">{fmtRatio(snap.ratios.apxToStrc100)}</td>
                  <td className="num">{fmtSignedPct(snap.ratios.apxToStrc100DiscountPct)}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="apyx-ref-foot">
            128 天历史参考带：常态中位 {snap.reference.calmMedian} · 全部中位 {snap.reference.median128d} · 压力中位 {snap.reference.stressMedian} · P5 低点 {snap.reference.p5Dip} · 关注 &lt;{snap.reference.dipTrigger} · 极端 &lt;{snap.reference.extremeDip}
          </p>
        </section>
      </div>

      <section className="apyx-card" aria-label="Curve 流动性与滑点">
        <div className="apyx-card-head">
          <h3>Curve 二级市场池深与分档滑点</h3>
          <span className="apyx-mono-sub">实测 get_dy(int128, int128, uint256) · 单档不可用时不阻塞其余档位</span>
        </div>
        <div className="apyx-grid-2">
          <CurvePoolCard pool={snap.curves.apxUsdc} />
          <CurvePoolCard pool={snap.curves.apyApx} />
        </div>
      </section>

      <section className="apyx-card" aria-label="Morpho Blue 借贷池与闪电贷">
        <div className="apyx-card-head">
          <h3>Morpho Blue 借贷池与 0% 闪电贷上限</h3>
          <div className="apyx-pill-row">
            <span className="apyx-pill info">0% 闪电贷池</span>
            <span className="apyx-pill muted">apyUSD {fmtCompactAmount(snap.morpho.flashLoanCaps.apyUsd)}</span>
            <span className="apyx-pill muted">apxUSD {fmtCompactAmount(snap.morpho.flashLoanCaps.apxUsd)}</span>
            <span className="apyx-pill muted">USDC {fmtCompactAmount(snap.morpho.flashLoanCaps.usdc)}</span>
          </div>
        </div>
        <div className="table-wrap">
          <table className="data apyx-table apyx-morpho-table">
            <thead>
              <tr>
                <th>市场（抵押 / 借出）</th>
                <th className="num">LLTV</th>
                <th className="num">总供给</th>
                <th className="num">总借出</th>
                <th className="num">可借流动</th>
                <th className="num">利用率</th>
                <th className="num">借款年化</th>
                <th className="num">存款年化</th>
                <th className="num">预言机价 / 偏离</th>
              </tr>
            </thead>
            <tbody>
              {snap.morpho.markets.length === 0 ? (
                <tr><td colSpan={9}><TableEmpty>暂未读取到 Morpho 市场数据</TableEmpty></td></tr>
              ) : snap.morpho.markets.map(m => {
                const highUtil = (m.utilization ?? 0) >= 0.9;
                const midUtil = !highUtil && (m.utilization ?? 0) >= 0.85;
                return <tr key={m.marketId}>
                  <td>
                    <div className="apyx-market-cell">
                      <strong>{m.label}</strong>
                      <span className={`apyx-pill ${m.source === 'onchain_fallback' ? 'warn' : 'muted'}`}>
                        {m.source === 'onchain_fallback' ? '链上兜底' : 'GraphQL'}
                      </span>
                    </div>
                    <small className="apyx-cell-sub">{fmtShortAddr(m.marketId)}</small>
                  </td>
                  <td className="num">{fmtFractionPct(m.lltv, 0)}</td>
                  <td className="num">
                    {fmtCompactAmount(m.supplyAssets)} {m.loanSymbol}
                    {m.supplyUsd !== null ? <small className="apyx-cell-sub">{fmtCompactUsd(m.supplyUsd)}</small> : null}
                  </td>
                  <td className="num">
                    {fmtCompactAmount(m.borrowAssets)} {m.loanSymbol}
                    {m.borrowUsd !== null ? <small className="apyx-cell-sub">{fmtCompactUsd(m.borrowUsd)}</small> : null}
                  </td>
                  <td className="num">
                    {fmtCompactAmount(m.liquidityAssets)} {m.loanSymbol}
                    {m.liquidityUsd !== null ? <small className="apyx-cell-sub">{fmtCompactUsd(m.liquidityUsd)}</small> : null}
                  </td>
                  <td className="num">
                    <span className={`apyx-pill ${highUtil ? 'err' : midUtil ? 'warn' : 'ok'}`}>
                      {fmtFractionPct(m.utilization, 2)}
                    </span>
                  </td>
                  <td className={`num${(m.borrowApy ?? 0) >= 0.25 ? ' apyx-num-warn' : ''}`}>{fmtFractionPct(m.borrowApy, 2)}</td>
                  <td className="num">{fmtFractionPct(m.supplyApy, 2)}</td>
                  <td className="num">
                    {fmtRatio(m.oraclePrice)}
                    {m.oracleVsSpotPct !== null ? (
                      <small className={`apyx-cell-sub${Math.abs(m.oracleVsSpotPct) >= 3 ? ' apyx-num-warn' : ''}`}>
                        vs 现货 {fmtSignedPct(m.oracleVsSpotPct)}
                      </small>
                    ) : null}
                  </td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="apyx-card" aria-label="STRC 永续合约对照">
        <div className="apyx-card-head">
          <h3>STRC 永续合约对照</h3>
          <div className="apyx-pill-row">
            <span className="apyx-pill muted">主参考：{snap.strc.primaryVenue ? venueDisplayName(snap.strc.primaryVenue) : '—'}</span>
            <span className="apyx-pill muted">标记价 {fmtUsdPrice(snap.strc.markPrice, 2)}</span>
            <span className="apyx-pill muted">vs Chainlink STRC {fmtSignedPct(snap.strc.perpVsOraclePct)}</span>
          </div>
        </div>
        <div className="table-wrap">
          <table className="data apyx-table">
            <thead>
              <tr>
                <th>交易所</th>
                <th>合约代码</th>
                <th className="num">标记价</th>
                <th className="num">买一 / 卖一</th>
                <th className="num">盘口点差</th>
                <th className="num">年化资金费</th>
                <th className="num">结算周期</th>
                <th className="num">更新</th>
              </tr>
            </thead>
            <tbody>
              {snap.strc.venues.length === 0 ? (
                <tr><td colSpan={8}><TableEmpty>暂无新鲜 STRC 永续报价（开启行情监控永续采集后将自动复用多所实时流）</TableEmpty></td></tr>
              ) : snap.strc.venues.map(v => (
                <tr key={`${v.venue}:${v.symbol}`}>
                  <td><strong>{venueDisplayName(v.venue)}</strong></td>
                  <td className="apyx-mono">{v.symbol}</td>
                  <td className="num">{fmtUsdPrice(v.markPrice, 2)}</td>
                  <td className="num">{v.bid !== null && v.ask !== null ? `${v.bid.toFixed(2)} / ${v.ask.toFixed(2)}` : '—'}</td>
                  <td className="num">{fmtBps(v.spreadBps)}</td>
                  <td className={`num${(v.fundingAnnualized ?? 0) < 0 ? ' apyx-num-err' : (v.fundingAnnualized ?? 0) > 0 ? ' apyx-num-ok' : ''}`}>
                    {fmtSignedFractionPct(v.fundingAnnualized, 1)}
                  </td>
                  <td className="num">{v.fundingIntervalHours !== null ? `${v.fundingIntervalHours}h` : '未知'}</td>
                  <td className="num">{fmtAge(v.updatedAt, now)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <details className="apyx-details">
        <summary>
          <ChevronDown size={15} aria-hidden="true" />
          <span>合约地址清单与锚定口径说明（以太坊主网）</span>
        </summary>
        <div className="apyx-details-body">
          <p>
            <strong>锚定机制：</strong>Apyx 2.0 的 <code>apxUSD</code> 并非直接锚定 <code>STRC / 100</code>。二级市场真实合理区间介于
            赎回净值（Redemption Value，含现金与国债缓冲）与总抵押净值（TCV）之间；链上 Accountable × Chainlink
            <code> Capped CR</code> 喂价代表封顶于 1.00 的官方抵押率。<code>apyUSD</code> 为 ERC-4626 收益凭证，带 20 天解锁冷却期，
            因此二级市场折价叠加了 <code>apxUSD / CR</code> 与 <code>apyUSD / 金库净值</code> 两层偏离。
          </p>
          <dl className="apyx-addr-grid">
            <div><dt>apxUSD</dt><dd className="apyx-mono">{APYX_CONTRACTS.apxUsd}</dd></div>
            <div><dt>apyUSD (ERC-4626)</dt><dd className="apyx-mono">{APYX_CONTRACTS.apyUsd}</dd></div>
            <div><dt>Chainlink Capped CR</dt><dd className="apyx-mono">{APYX_CONTRACTS.crOracle}</dd></div>
            <div><dt>Chainlink STRC / USD</dt><dd className="apyx-mono">{APYX_CONTRACTS.strcOracle}</dd></div>
            <div><dt>Curve apxUSD / USDC</dt><dd className="apyx-mono">{APYX_CONTRACTS.curveApxUsdc}</dd></div>
            <div><dt>Curve apyUSD / apxUSD</dt><dd className="apyx-mono">{APYX_CONTRACTS.curveApyApx}</dd></div>
            <div><dt>Morpho Blue 单例</dt><dd className="apyx-mono">{APYX_CONTRACTS.morphoBlue}</dd></div>
            <div><dt>Multicall3</dt><dd className="apyx-mono">{APYX_CONTRACTS.multicall3}</dd></div>
          </dl>
        </div>
      </details>
    </div>
  </section>;
}
