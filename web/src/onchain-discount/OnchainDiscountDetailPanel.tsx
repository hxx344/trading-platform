// 单标的折价与「砸盘 vs 超发」取证详情面板。
import { memo } from 'react';
import {
  ASSET_CATEGORY_LABELS,
  CHAIN_CONFIGS,
  DETAIL_TIME_RANGES,
  VERDICT_LABELS,
  shortAddress,
} from '../../../src/onchain-discount/contracts.ts';
import type {
  DetailTimeRange,
  OnchainDiscountDetailView,
} from '../../../src/onchain-discount/types.ts';
import { clock } from '../labels.ts';
import { readFailure, type ResourceSnapshot } from '../live-resource.ts';
import { Callout, StatePanel } from '../StateViews.tsx';
import { OnchainDiscountDualPlot } from './OnchainDiscountDualPlot.tsx';
import {
  formatDiscountPct,
  formatPriceUsd,
  formatSignedPct,
  formatSupplyCompact,
  formatUsdCompact,
  verdictToneClass,
} from './onchain-discount-form.ts';

export const OnchainDiscountDetailPanel = memo(function OnchainDiscountDetailPanel({
  targetId,
  range,
  alertThresholdPct,
  read,
  busy,
  onRangeChange,
  onRefreshTarget,
  onToggleEnabled,
  onDeleteCustom,
  onClose,
}: {
  targetId: string;
  range: DetailTimeRange;
  alertThresholdPct: number;
  read: ResourceSnapshot<OnchainDiscountDetailView>;
  busy: boolean;
  onRangeChange: (next: DetailTimeRange) => void;
  onRefreshTarget: (id: string) => void;
  onToggleEnabled: (id: string, enabled: boolean) => void;
  onDeleteCustom: (id: string) => void;
  onClose: () => void;
}) {
  const failure = readFailure(read);
  if (failure) {
    return <section className="panel"><div className="panel-body">
      <StatePanel kind="error" title="读取标的取证详情失败" detail={failure} />
    </div></section>;
  }
  if (!read.data) {
    return <section className="panel"><div className="panel-body">
      <StatePanel kind="loading" title="正在加载折价与供给取证曲线…" />
    </div></section>;
  }
  const detail = read.data;
  const item = detail.item;
  if (!item) {
    return <section className="panel"><div className="panel-body">
      <StatePanel kind="empty" title="未找到该监控标的" detail={`ID: ${targetId}`} />
    </div></section>;
  }

  const { target, latest, spot, dex } = item;
  const chain = CHAIN_CONFIGS[target.chainId];
  const verdict = latest?.verdict ?? 'normal';

  return <section className="panel" aria-label="单标的取证详情">
    <div className="section-head">
      <div>
        <h2>
          {target.tokenSymbol} <span className="muted">({chain.name} · 锚定 {target.anchorSymbol})</span>{' '}
          <span className={`od-badge ${verdictToneClass(verdict)}`}>{VERDICT_LABELS[verdict]}</span>
        </h2>
        <p>
          {ASSET_CATEGORY_LABELS[target.category]}
          {target.protocol ? ` · ${target.protocol}` : ''}
          {' · 合约 '}
          <span className="od-mono-short">{shortAddress(target.tokenAddress, 8, 6)}</span>
          {` · 精度 ${target.decimals}`}
        </p>
      </div>
      <div className="od-head-actions">
        <div role="group" aria-label="详情时间窗" className="od-head-actions">
          {DETAIL_TIME_RANGES.map(r => (
            <button
              key={r}
              type="button"
              className={'button ' + (range === r ? 'primary' : 'secondary')}
              aria-pressed={range === r}
              onClick={() => onRangeChange(r)}
            >{r}</button>
          ))}
        </div>
        <button type="button" className="button primary" disabled={busy} onClick={() => onRefreshTarget(target.id)}>
          {busy ? '复查中…' : '立即取证'}
        </button>
        <button type="button" className="button secondary" disabled={busy} onClick={() => onToggleEnabled(target.id, !target.enabled)}>
          {target.enabled ? '停用标的' : '恢复监控'}
        </button>
        {target.origin === 'custom' ? (
          <button type="button" className="button danger" disabled={busy} onClick={() => onDeleteCustom(target.id)}>删除</button>
        ) : null}
        <button type="button" className="button secondary" onClick={onClose}>收起</button>
      </div>
    </div>

    <div className="panel-body">
      {latest ? (
        <Callout tone={verdict === 'overmint' || verdict === 'mint_and_dump' ? 'error' : verdict === 'dump' || verdict === 'rate_anomaly' ? 'warning' : 'info'}>
          <strong>{VERDICT_LABELS[verdict]}（置信度：{latest.confidence === 'high' ? '高' : latest.confidence === 'medium' ? '中' : '低'}）</strong>
          {' — '}{latest.summary}
        </Callout>
      ) : null}

      {latest && (latest.evidence.reasons.length > 0 || latest.evidence.missingEvidence.length > 0) ? (
        <div className="od-detail-grid">
          {latest.evidence.reasons.length > 0 ? (
            <div>
              <h3>命中依据</h3>
              <ul className="od-evidence-list">
                {latest.evidence.reasons.map((r, i) => <li key={i}>{r}</li>)}
              </ul>
            </div>
          ) : null}
          {latest.evidence.missingEvidence.length > 0 ? (
            <div>
              <h3>缺失/待核实证据（fail-closed）</h3>
              <ul className="od-evidence-list">
                {latest.evidence.missingEvidence.map((m, i) => <li key={i}>{m}</li>)}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      {latest ? (
        <dl className="facts">
          <dt>链上折价</dt><dd className="od-num">{formatDiscountPct(latest.discountPct)}</dd>
          <dt>链上价 / 公允锚价</dt><dd className="od-num">{formatPriceUsd(latest.onchainPriceUsd)} / {formatPriceUsd(latest.fairPriceUsd)}</dd>
          {latest.onchainExchangeRate !== null ? <><dt>LST 链上兑换汇率</dt><dd className="od-num">{latest.onchainExchangeRate.toFixed(6)}</dd></> : null}
          <dt>总供给（最新）</dt><dd className="od-num">{formatSupplyCompact(latest.totalSupplyFormatted)} {target.tokenSymbol}</dd>
          <dt>15m / 1h / 24h 供给变化</dt>
          <dd className="od-num">
            {formatSignedPct(latest.supplyDelta15mPct)} / {formatSignedPct(latest.supplyDelta1hPct)} / {formatSignedPct(latest.supplyDelta24hPct)}
          </dd>
          <dt>1h Mint 美元 / 占池深比</dt>
          <dd className="od-num">
            {formatUsdCompact(latest.mintUsd1h)} / {latest.mintToLiquidityRatio !== null ? `${(latest.mintToLiquidityRatio * 100).toFixed(0)}%` : '—'}
          </dd>
          <dt>DEX 池深 / 1h 成交额</dt><dd className="od-num">{formatUsdCompact(latest.totalLiquidityUsd)} / {formatUsdCompact(latest.volumeH1Usd)}</dd>
          <dt>5m / 1h 卖单占比</dt>
          <dd className="od-num">
            {latest.sellPressureM5 !== null ? `${(latest.sellPressureM5 * 100).toFixed(0)}%` : '—'} / {latest.sellPressureH1 !== null ? `${(latest.sellPressureH1 * 100).toFixed(0)}%` : '—'}
          </dd>
          <dt>最近采样</dt><dd>{clock(latest.ts)}</dd>
        </dl>
      ) : null}

      <OnchainDiscountDualPlot
        targetId={target.id}
        range={range}
        tokenSymbol={target.tokenSymbol}
        series={detail.series}
        alertThresholdPct={alertThresholdPct}
      />

      <div className="od-detail-grid">
        <div>
          <h3>近期链上 Mint 事件与二跳转出取证（最近 {detail.mintEvents.length} 笔）</h3>
          {detail.mintEvents.length === 0 ? (
            <p className="muted">近期未扫描到新增铸造事件（或当前未触发按需扫描）。</p>
          ) : (
            <div className="table-wrap">
              <table className="data od-subtable">
                <thead>
                  <tr><th>块高</th><th>接收地址</th><th>铸造量</th><th>美元估算</th><th>转出占比</th><th>交易</th></tr>
                </thead>
                <tbody>
                  {detail.mintEvents.slice(0, 15).map(ev => (
                    <tr key={`${ev.txHash}:${ev.logIndex}`}>
                      <td className="od-num">{ev.blockNumber}</td>
                      <td className="od-mono-short">{shortAddress(ev.recipient, 6, 4)}</td>
                      <td className="od-num">{formatSupplyCompact(ev.amountFormatted)}</td>
                      <td className="od-num">{formatUsdCompact(ev.amountUsd)}</td>
                      <td className="od-num">{ev.transferredOutRatio !== null ? `${(ev.transferredOutRatio * 100).toFixed(0)}%` : '—'}</td>
                      <td className="od-mono-short">{shortAddress(ev.txHash, 6, 4)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div>
          <h3>现货多所锚价与 DEX 主池</h3>
          {spot && spot.venues.length > 0 ? (
            <div className="table-wrap">
              <table className="data od-subtable">
                <thead><tr><th>交易所</th><th>交易对</th><th>现价</th><th>24h 成交额</th><th>状态</th></tr></thead>
                <tbody>
                  {spot.venues.map(v => (
                    <tr key={`${v.venue}:${v.symbol}`}>
                      <td>{v.venue.toUpperCase()}</td>
                      <td className="od-mono-short">{v.symbol}</td>
                      <td className="od-num">{formatPriceUsd(v.priceUsd)}</td>
                      <td className="od-num">{formatUsdCompact(v.volume24hUsd)}</td>
                      <td>{v.outlier ? '离群剔除' : '计入中位数'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="muted">当前锚价口径：{latest?.spotQuorum ?? '—'}</p>}

          {dex?.primaryPool ? (
            <p className="muted">
              主池：{dex.primaryPool.dexId}（{target.tokenSymbol}/{dex.primaryPool.quoteSymbol}）· 池深 {formatUsdCompact(dex.primaryPool.liquidityUsd)} · 1h 买卖 {dex.buysH1}/{dex.sellsH1}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  </section>;
});
