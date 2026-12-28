// 合约价差资金费模式下含 Variational 组合的展开详情面板（懒加载，复用 VarScreenerHistoryPanel 15 分钟桶曲线）。
import type { VarPairMeta } from './perpetual-variational.ts';
import { VarPairFundingHistoryChart } from '../var-screener/VarScreenerHistoryPanel.tsx';
import {
  formatBps,
  formatFunding,
  formatPayback,
  formatUsd,
  stabilityGradeLabel,
  venueLabel,
  type FundingHistoryWindow,
} from '../var-screener/var-screener.ts';

const stampFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function formatTime(at: number | null | undefined): string {
  return typeof at === 'number' && Number.isFinite(at) && at > 0 ? stampFormat.format(at) : '—';
}

export function PerpetualVarDetail({
  meta,
  pageWindow,
  restAt,
  statsUnsupported,
  onExpired,
}: {
  meta: VarPairMeta;
  pageWindow: FundingHistoryWindow;
  restAt: number | null;
  statsUnsupported: boolean;
  onExpired: () => void;
}) {
  const { varItem, extVenue, extFunding, direction, stability, payback, reversedAgainstRow, flipped } = meta;
  const diffSign: 1 | -1 = direction === 'long_var_short_ext' ? 1 : -1;
  const dirLabel = direction === 'long_var_short_ext'
    ? `做多 Variational / 做空 ${venueLabel(extVenue)}`
    : `做多 ${venueLabel(extVenue)} / 做空 Variational`;
  const legendLabel = direction === 'long_var_short_ext'
    ? `本方向净费差（${venueLabel(extVenue)} − Var）`
    : `本方向净费差（Var − ${venueLabel(extVenue)}）`;

  return (
    <div className="perp-var-detail" data-perp-var-detail={`${varItem.symbol}:${extVenue}`}>
      <div className="perp-var-summary-grid">
        <div className="perp-var-card">
          <h4>Variational 统计口径（{varItem.ticker}）</h4>
          <dl>
            <div><dt>当前方向</dt><dd>{dirLabel}</dd></div>
            <div><dt>标记价</dt><dd>{varItem.markPrice.toLocaleString('en-US', { maximumSignificantDigits: 7 })} USDC</dd></div>
            <div><dt>三档点差</dt><dd>Base {formatBps(varItem.spreadBaseBps)} · 1k {formatBps(varItem.spread1kBps)} · 100k {formatBps(varItem.spread100kBps)}</dd></div>
            <div><dt>总 OI / 24h 成交</dt><dd>{formatUsd(varItem.totalOiUsd)} / {formatUsd(varItem.volume24hUsd)}</dd></div>
            <div><dt>统计快照</dt><dd>{formatTime(restAt)} 北京时间（30–60s 边缘缓存）</dd></div>
          </dl>
        </div>

        <div className="perp-var-card">
          <h4>点差回本与稳定度拆解</h4>
          <dl>
            <div>
              <dt>稳定度（{pageWindow}）</dt>
              <dd>
                {stability ? <>
                  <span className={`scanner-var-stab-badge ${reversedAgainstRow ? 'reversed' : stability.grade}`}>
                    {reversedAgainstRow ? '历史反向' : stabilityGradeLabel(stability.grade)}
                  </span>
                  {flipped && !reversedAgainstRow ? <span className="scanner-var-stab-badge flipped">已反转</span> : null}
                  {' '}
                  {stability.sufficient
                    ? `本方向均差 ${formatFunding(meta.orientedMeanDiffAnn)} · 同向 ${stability.sameDirPct !== null ? `${stability.sameDirPct.toFixed(0)}%` : '—'} · 翻 ${stability.flips} 次`
                    : `${stability.samples} 桶 / ${stability.spanHours.toFixed(1)}h`}
                </> : '暂无历史采样桶'}
              </dd>
            </div>
            <div>
              <dt>外所成本</dt>
              <dd>
                {venueLabel(extVenue)} 点差 {extFunding.spreadBps !== null && extFunding.spreadBps !== undefined ? formatBps(extFunding.spreadBps) : '待补'}
                {' · '}吃单费 {extFunding.takerFeeBps !== null && extFunding.takerFeeBps !== undefined ? `${extFunding.takerFeeBps} bp` : '待核'}
              </dd>
            </div>
            <div>
              <dt>点差回本（吃单）</dt>
              <dd>
                {payback
                  ? <><strong>{formatPayback(payback, 'current')}</strong>（总成本 {formatBps(payback.totalCostBps)}{payback.missingNote ? ` · ${payback.missingNote}` : ''}）</>
                  : '当前方向无正费差或缺少 Var 点差'}
              </dd>
            </div>
            <div>
              <dt>跨所口径说明</dt>
              <dd>Variational 无公开盘口 WS、小时 K 线与历史已结算接口，仅参与资金费对比，不计算实时开仓价差与质量评分。</dd>
            </div>
          </dl>
        </div>
      </div>

      <VarPairFundingHistoryChart
        key={pageWindow}
        list="perpetual.varHistory"
        symbol={varItem.symbol}
        venue={extVenue}
        pageWindow={pageWindow}
        fallbackStability={stability}
        statsUnsupported={statsUnsupported}
        diffSign={diffSign}
        diffLegendLabel={legendLabel}
        onExpired={onExpired}
      />
    </div>
  );
}

export function PerpetualVarQuoteBanner({
  meta,
  restAt,
}: {
  meta: VarPairMeta;
  restAt: number | null;
}) {
  const { varItem } = meta;
  return (
    <div className="perp-var-quote-banner">
      <strong>Variational · {varItem.ticker}（USDC 参考标记价）</strong>
      <span>标记价 {varItem.markPrice.toLocaleString('en-US', { maximumSignificantDigits: 7 })} USDC</span>
      <span>年化资金费 {formatFunding(varItem.fundingAnnualized)}</span>
      <span>点差 Base {formatBps(varItem.spreadBaseBps)} / 1k {formatBps(varItem.spread1kBps)} / 100k {formatBps(varItem.spread100kBps)}</span>
      <span>统计时间 {formatTime(restAt)} 北京时间</span>
    </div>
  );
}

export default PerpetualVarDetail;
