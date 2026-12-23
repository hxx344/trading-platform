// Cap 主力向 Upbit 充币进度、待充值筹码库存与 Upbit 盘口微结构面板（挂载在 #/cap-yt/dump，docs/cap-yt.md）。
// 仅展示角色名、短地址与聚合统计，零 42 位以太坊地址、零内联 style=、零浏览器直连外部接口。
import type {
  CapDumpFlowKind,
  CapDumpScanStatusView,
  CapDumpWalletView,
  CapYtDumpMonitorView,
} from '../../../src/cap-yt/dump-model.ts';
import type { CapYtFundingVenueView, CapYtSourceHealth } from '../../../src/cap-yt/model.ts';
import { TableEmpty } from '../StateViews.tsx';
import {
  capYtHref,
  fmtAge,
  fmtCompactNum,
  fmtCompactUsd,
  fmtDateTime,
  fmtEth,
  fmtIsoShort,
  fmtKrw,
  fmtPct,
  fmtPriceUsd,
  fmtSignedPct,
  summarizeCapYtFundingOi,
} from './cap-yt-form.ts';

interface Props {
  dump?: CapYtDumpMonitorView;
  funding: readonly CapYtFundingVenueView[];
  rawFunding: readonly CapYtFundingVenueView[];
  upbitHealth?: CapYtSourceHealth;
  rpcHealth?: CapYtSourceHealth;
  sourceNow: number;
}

const MAJOR_PERP_VENUES = new Set(['binance', 'bybit', 'okx', 'bitget']);

function scanPillSpec(scan: CapDumpScanStatusView): { tone: 'ok' | 'warn' | 'err' | 'muted'; text: string } {
  switch (scan.state) {
    case 'live':
      return {
        tone: 'ok',
        text: scan.lastScannedBlock ? `实时同步 · #${scan.lastScannedBlock}` : '实时同步',
      };
    case 'catching_up':
      return {
        tone: 'warn',
        text: `追赶中（落后 ${scan.behindBlocks} 块）`,
      };
    case 'gap_detected':
      return {
        tone: 'err',
        text: `存在断层（缺 ${scan.gapBlocks} 块 · 当前为下限）`,
      };
    case 'error':
      return {
        tone: 'err',
        text: scan.error ? `扫描异常：${scan.error}` : '扫描异常',
      };
    default:
      return { tone: 'muted', text: '待机（按需扫描）' };
  }
}

function flowKindMeta(kind: CapDumpFlowKind): { label: string; tone: 'err' | 'warn' | 'info' | 'ok' } {
  switch (kind) {
    case 'upbit_deposit': return { label: '充入 Upbit', tone: 'err' };
    case 'safe_outflow': return { label: 'Safe 转出', tone: 'warn' };
    case 'bybit_to_cluster': return { label: 'Bybit 提币', tone: 'info' };
    case 'upbit_hot_in': return { label: 'Upbit 热入', tone: 'warn' };
    case 'upbit_hot_out': return { label: 'Upbit 热出', tone: 'ok' };
  }
}

function walletGasBadge(w: CapDumpWalletView) {
  if (w.role === 'multisig') return <span className="capyt-badge info">多签金库</span>;
  if (w.role === 'exchange_hot') return <span className="capyt-badge">交易所热仓</span>;
  if (w.role === 'router') return <span className="capyt-badge">路由通道</span>;
  if (w.gasReady === true) return <span className="capyt-badge warn">已装 Gas</span>;
  if (w.gasReady === false) return <span className="capyt-badge">休眠待机</span>;
  return <span className="capyt-badge">未读</span>;
}

function depthUsdCell(usd: number | null, complete: boolean): string {
  if (usd === null) return '—';
  return `${complete ? '' : '≥'}${fmtCompactUsd(usd)}`;
}

function depthCapCell(cap: number | null, complete: boolean): string {
  if (cap === null) return '—';
  return `${complete ? '' : '≥'}${fmtCompactNum(cap, 2)} CAP`;
}

export function CapYtDumpPanel({ dump, funding, rawFunding, upbitHealth, rpcHealth, sourceNow }: Props) {
  const missingBalanceLabel = !rpcHealth || (rpcHealth.at === null && !rpcHealth.error)
    ? '等待采样'
    : (!rpcHealth.ok ? 'RPC 暂不可用' : '读取失败');
  if (!dump) {
    return (
      <section className="panel capyt-panel" aria-label="主力充币与盘面监控">
        <div className="section-head">
          <h2>主力充币与 Upbit 盘面监控</h2>
        </div>
        <TableEmpty>正在初始化链上主力集群与 Upbit 盘面数据…</TableEmpty>
      </section>
    );
  }

  const { progress, inventory, wallets, upbit, recentEvents, historicalWaves, scan } = dump;
  const pill = scanPillSpec(scan);
  const progressClamped = Math.max(0, Math.min(100, Number.isFinite(progress.progressVsDec17Pct) ? progress.progressVsDec17Pct : 0));
  const coreWallets = wallets.filter(w => w.group === 'core');
  const otherWallets = wallets.filter(w => w.group !== 'core');
  const fundingOi = summarizeCapYtFundingOi(funding, rawFunding);
  const netHotTone = progress.upbitHotNetExternalCap > 0
    ? 'capyt-neg'
    : progress.upbitHotNetExternalCap < 0
      ? 'capyt-pos'
      : '';
  const premTone = upbit.premiumPct === null
    ? ''
    : upbit.premiumPct <= -1.0
      ? 'capyt-neg'
      : upbit.premiumPct >= 1.0
        ? 'capyt-pos'
        : '';

  return <>
    {/* 1. 本轮充币进度与通道状态 */}
    <section className="panel capyt-panel" aria-label="本轮向 Upbit 充币进度">
      <div className="section-head">
        <div className="capyt-head-stack">
          <h2>本轮向 Upbit 充币进度</h2>
          <span className="capyt-meta">
            对标 12/17 暴跌波段（{fmtCompactNum(progress.baselineDec17Cap, 2)} CAP / {progress.baselineDec17Channels} 通道） · 冷启动锚点 #{progress.anchorBlock}（{fmtIsoShort(progress.anchorAtIso)}）
          </span>
        </div>
        <div className="capyt-pills">
          <span className={`capyt-pill ${pill.tone}`} title={scan.error ?? undefined}>{pill.text}</span>
          {scan.discoveredChannels > 0 ? (
            <span className="capyt-pill warn">两跳发现新通道 {scan.discoveredChannels} 条</span>
          ) : null}
          <a className="capyt-inline-link capyt-meta" href={capYtHref('alerts')}>配置飞书阈值 →</a>
        </div>
      </div>

      {!progress.ledgerComplete || scan.state === 'gap_detected' ? (
        <p className="capyt-note err" role="status">
          链上扫描曾跳过 {scan.gapBlocks} 个区块（超过单次 7,200 块追赶上限），以下本轮累计充币与笔数仅为已观测下限，不可视为全量闭环。
        </p>
      ) : null}

      <div className="capyt-dump-progress-box">
        <div className="capyt-prog-head">
          <div className="capyt-prog-title">
            <span className="capyt-prog-label">
              本轮已充 Upbit：{fmtCompactNum(progress.depositedCap, 2)} CAP
              {progress.depositedUsd !== null ? `（约 ${fmtCompactUsd(progress.depositedUsd)}）` : ''}
            </span>
            {!progress.ledgerComplete ? <span className="capyt-badge err">已知下限</span> : null}
          </div>
          <strong className="capyt-prog-metric num">
            占 12/17 砸盘量 {fmtPct(progress.progressVsDec17Pct, 1)}
          </strong>
        </div>
        <progress
          className={`capyt-progress capyt-progress-dump${progressClamped >= 50 ? ' high' : ''}`}
          max={100}
          value={progressClamped}
          aria-label={`本轮向 Upbit 充币进度 ${fmtPct(progress.progressVsDec17Pct, 1)}`}
        />
        <div className="capyt-prog-foot">
          <span className="num">本轮充币 {progress.depositTxCount} 笔</span>
          <span className="num">已激活通道 {progress.activeChannels} / {progress.knownChannels} 已知通道</span>
          <span className="num">轮次起点 {fmtIsoShort(progress.roundStartIso)}</span>
        </div>
      </div>

      <div className="capyt-dump-metrics">
        <div className="capyt-dump-metric">
          <span>主力累计充入 Upbit</span>
          <strong className="num">{fmtCompactNum(progress.depositedCap, 2)} CAP</strong>
          <small className="num">
            {progress.depositedUsd !== null ? `估值 ${fmtCompactUsd(progress.depositedUsd)}` : '等待现价'} · {progress.depositTxCount} 笔
          </small>
        </div>
        <div className="capyt-dump-metric">
          <span>通道启用广度</span>
          <strong className="num">{progress.activeChannels} / {progress.knownChannels} 条</strong>
          <small>12/17 暴跌前启 7 通道；多钱包并发为开砸前兆</small>
        </div>
        <div className="capyt-dump-metric">
          <span>Upbit 热仓外部流入 / 流出</span>
          <strong className="num">
            +{fmtCompactNum(progress.upbitHotExternalInCap, 2)} / -{fmtCompactNum(progress.upbitHotExternalOutCap, 2)}
          </strong>
          <small>已排除 Upbit 冷热互转（仅统计外部净流量）</small>
        </div>
        <div className="capyt-dump-metric">
          <span>Upbit 全所外部净流向</span>
          <strong className={`num ${netHotTone}`}>
            {progress.upbitHotNetExternalCap > 0 ? '+' : ''}{fmtCompactNum(progress.upbitHotNetExternalCap, 2)} CAP
          </strong>
          <small>{progress.upbitHotNetExternalCap > 0 ? '外部净流入偏卖压' : '外部净提现，筹码暂未集中涌入'}</small>
        </div>
      </div>
    </section>

    {/* 2. 待充值筹码拆解（核心可证 vs Bybit 滞留估算） */}
    <section className="panel capyt-panel" aria-label="待充值筹码拆解">
      <div className="section-head">
        <div className="capyt-head-stack">
          <h2>待充值筹码拆解</h2>
          <span className="capyt-meta">
            核心 8 仓严格按链上 Multicall3 实读汇总（缺任一仓不拼半数合计）；Bybit 滞留为估算值，路由与观察仓单独列示
          </span>
        </div>
        {inventory.combinedOverhangEstimateCap !== null ? (
          <span className="capyt-pill muted num">
            综合悬顶参考（链上核心 + Bybit 估算）≈ {fmtCompactNum(inventory.combinedOverhangEstimateCap, 2)} CAP
          </span>
        ) : null}
      </div>

      <div className="capyt-dump-cards">
        <article className="capyt-dump-card">
          <div className="capyt-kpi-top">
            <span className="capyt-kpi-label">链上核心待充合计（8 仓）</span>
            {inventory.corePendingCap !== null ? (
              <span className="capyt-badge ok num">{inventory.coreReadCount}/{inventory.coreTotalCount} 实读</span>
            ) : (
              <span className="capyt-badge warn num">部分可读 {inventory.coreReadCount}/{inventory.coreTotalCount}</span>
            )}
          </div>
          <strong className="capyt-dump-card-val num">
            {inventory.corePendingCap !== null ? `${fmtCompactNum(inventory.corePendingCap, 2)} CAP` : '等待全仓读通'}
          </strong>
          <div className="capyt-kpi-sub">
            <span>估值：{fmtCompactUsd(inventory.corePendingUsd)}</span>
            <span>仅计入 Safe 多签 + 2 新仓 + 5 残留分仓</span>
          </div>
        </article>

        <article className="capyt-dump-card">
          <div className="capyt-kpi-top">
            <span className="capyt-kpi-label">主力核心构成</span>
            <span className="capyt-badge info">链上可证</span>
          </div>
          <strong className="capyt-dump-card-val num">Safe {fmtCompactNum(inventory.safeCap, 2)}</strong>
          <div className="capyt-kpi-sub">
            <span className="num">已装弹新仓 (0x6c40)：{fmtCompactNum(inventory.stagedNewCap, 2)} CAP</span>
            <span className="num">中转 + 5 残留分仓：{fmtCompactNum(inventory.residualCap, 2)} CAP</span>
          </div>
        </article>

        <article className="capyt-dump-card">
          <div className="capyt-kpi-top">
            <span className="capyt-kpi-label">Bybit 滞留待提估算</span>
            <span className="capyt-badge warn">估算</span>
          </div>
          <strong className="capyt-dump-card-val num">
            {fmtCompactNum(inventory.bybitEstimate.estimatedRemainingCap, 2)} CAP
          </strong>
          <div className="capyt-kpi-sub">
            <span className="num">
              12/19 转入 {fmtCompactNum(inventory.bybitEstimate.initialStagedCap, 2)} − 已追踪提币 {fmtCompactNum(inventory.bybitEstimate.trackedOutflowCap, 2)}（≈ {fmtCompactUsd(inventory.bybitEstimate.estimatedRemainingUsd)}）
            </span>
            <span>{inventory.bybitEstimate.note}</span>
          </div>
        </article>

        <article className="capyt-dump-card">
          <div className="capyt-kpi-top">
            <span className="capyt-kpi-label">路由 / 热仓 / 观察区</span>
            <span className="capyt-badge">不计核心合计</span>
          </div>
          <strong className="capyt-dump-card-val num">路由 {fmtCompactNum(inventory.routerCap, 2)}</strong>
          <div className="capyt-kpi-sub">
            <span className="num">同期观察仓 (0x7a84)：{fmtCompactNum(inventory.watchCap, 2)} CAP</span>
            <span className="num">Upbit 热钱包：{fmtCompactNum(inventory.upbitHotCap, 2)} CAP</span>
          </div>
        </article>
      </div>
    </section>

    {/* 3. Upbit KRW-CAP 盘口微结构 & 跨所永续费率/OI 对照 */}
    <div className="capyt-two-col">
      <section className="panel capyt-panel" aria-label="Upbit KRW-CAP 盘口微结构">
        <div className="section-head">
          <div className="capyt-head-stack">
            <h2>Upbit KRW-CAP 盘口微结构</h2>
            <span className="capyt-meta">
              {upbit.fxBasisLabel}
              {upbit.krwUsdt !== null ? `（1 USDT = ${upbit.krwUsdt.toFixed(0)} KRW）` : ''}
              {upbit.ok && upbitHealth?.at != null ? ` · 盘口更新于 ${fmtAge(upbitHealth.at, sourceNow)}` : ''}
              {upbit.ok && upbit.priceKrw === null ? ' · 成交行情已过期或缺失' : ''}
              {upbit.ok && upbit.krwUsdt === null ? ' · 汇率已过期或缺失' : ''}
            </span>
          </div>
          <span className={`capyt-pill ${upbit.ok ? 'ok' : (upbitHealth?.error ? 'err' : 'muted')}`}>
            {upbit.ok ? `${upbit.levels} 档深度` : (upbitHealth?.error ?? '等待采样')}
          </span>
        </div>

        {!upbit.ok ? (
          <TableEmpty>
            Upbit 盘口暂不可用{upbitHealth?.error ? `（${upbitHealth.error}）` : '，正在等待下一次公共接口采样'}
          </TableEmpty>
        ) : <>
          <dl className="capyt-kv-grid">
            <div>
              <dt>Upbit 现价 / 24h 涨跌</dt>
              <dd className="num">
                {upbit.priceKrw === null ? '—' : fmtKrw(upbit.priceKrw)}
                {upbit.priceUsd !== null ? `（${fmtPriceUsd(upbit.priceUsd, 5)}）` : null}
                {upbit.change24hPct !== null ? (
                  <span className={`capyt-tag ${upbit.change24hPct >= 0 ? 'info' : 'err'}`}>
                    {fmtSignedPct(upbit.change24hPct, 2)}
                  </span>
                ) : null}
              </dd>
            </div>
            <div>
              <dt>相对全球参考价溢价</dt>
              <dd className={`num ${premTone}`}>
                {fmtSignedPct(upbit.premiumPct, 2)}
                <span className="capyt-cell-sub">
                  参考价：{upbit.refPriceUsd !== null ? `${fmtPriceUsd(upbit.refPriceUsd, 5)} (${upbit.refPriceSource ?? '—'})` : '参考价已过期或缺失'}
                </span>
              </dd>
            </div>
            <div>
              <dt>24h 成交量</dt>
              <dd className="num">
                {upbit.volume24hCap === null ? '—' : `${fmtCompactNum(upbit.volume24hCap, 2)} CAP`}
                {upbit.volume24hUsd !== null ? <span className="capyt-cell-sub">约 {fmtCompactUsd(upbit.volume24hUsd)}</span> : null}
              </dd>
            </div>
            <div>
              <dt>买一 / 卖一 · 点差</dt>
              <dd className="num">
                {fmtKrw(upbit.bestBidKrw)} / {fmtKrw(upbit.bestAskKrw)}
                <span className="capyt-cell-sub">
                  点差 {upbit.spreadBps !== null ? `${upbit.spreadBps.toFixed(1)} bps` : '—'}
                </span>
              </dd>
            </div>
          </dl>

          <div className="capyt-table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>盘口区间</th>
                  <th className="num">挂单量 (CAP)</th>
                  <th className="num">挂单额 (USD)</th>
                  <th>覆盖完整度</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td><strong>-2% 买盘承接</strong></td>
                  <td className="num">{depthCapCell(upbit.bid2Cap, upbit.bid2Complete)}</td>
                  <td className="num">{depthUsdCell(upbit.bid2Usd, upbit.bid2Complete)}</td>
                  <td>
                    {upbit.bid2Complete
                      ? <span className="capyt-badge ok">完整覆盖</span>
                      : <span className="capyt-badge warn">仅前 {upbit.levels} 档下限</span>}
                  </td>
                </tr>
                <tr>
                  <td><strong>-5% 买盘承接</strong></td>
                  <td className="num">{depthCapCell(upbit.bid5Cap, upbit.bid5Complete)}</td>
                  <td className="num">{depthUsdCell(upbit.bid5Usd, upbit.bid5Complete)}</td>
                  <td>
                    {upbit.bid5Complete
                      ? <span className="capyt-badge ok">完整覆盖</span>
                      : <span className="capyt-badge warn">仅前 {upbit.levels} 档下限</span>}
                  </td>
                </tr>
                <tr>
                  <td><strong>+2% 卖盘压单</strong></td>
                  <td className="num">{depthCapCell(upbit.ask2Cap, upbit.ask2Complete)}</td>
                  <td className="num">{depthUsdCell(upbit.ask2Usd, upbit.ask2Complete)}</td>
                  <td>
                    {upbit.ask2Complete
                      ? <span className="capyt-badge ok">完整覆盖</span>
                      : <span className="capyt-badge warn">仅前 {upbit.levels} 档下限</span>}
                  </td>
                </tr>
                <tr>
                  <td><strong>+5% 卖盘压单</strong></td>
                  <td className="num">{depthCapCell(upbit.ask5Cap, upbit.ask5Complete)}</td>
                  <td className="num">{depthUsdCell(upbit.ask5Usd, upbit.ask5Complete)}</td>
                  <td>
                    {upbit.ask5Complete
                      ? <span className="capyt-badge ok">完整覆盖</span>
                      : <span className="capyt-badge warn">仅前 {upbit.levels} 档下限</span>}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="capyt-footnote">
            盘口仅统计前 {upbit.levels} 档时自动标注「下限」，并抑制 -2% 买盘撤单告警，避免薄档位误报。
          </p>
        </>}
      </section>

      <section className="panel capyt-panel" aria-label="跨所永续费率与 OI 对照">
        <div className="section-head">
          <div className="capyt-head-stack">
            <h2>跨所永续费率与 OI 对照</h2>
            <span className="capyt-meta">横盘期间 ≥3 家主流所年化费率 ≥+60% 常对应多头拥挤，需警惕拉高诱多后砸盘</span>
          </div>
        </div>
        <div className="capyt-table-wrap">
          {funding.length === 0 ? (
            <TableEmpty>暂无跨所永续行情数据</TableEmpty>
          ) : (
            <table className="data">
              <thead>
                <tr>
                  <th>交易所</th>
                  <th className="num">标记价</th>
                  <th className="num">年化费率</th>
                  <th className="num">未平仓量 (OI)</th>
                </tr>
              </thead>
              <tbody>
                {funding.map(item => {
                  const isMajor = MAJOR_PERP_VENUES.has(item.venue.trim().toLowerCase());
                  const ann = item.fundingAnnualizedPct;
                  const rateCls = ann === null
                    ? ''
                    : ann >= 60
                      ? 'capyt-neg'
                      : ann >= 30
                        ? 'capyt-warn-text'
                        : ann < 0
                          ? 'capyt-pos'
                          : '';
                  return (
                    <tr key={`${item.venue}:${item.symbol}`}>
                      <td>
                        <strong>{item.venue}</strong>
                        {isMajor ? <span className="capyt-tag info">主所</span> : null}
                      </td>
                      <td className="num">{fmtPriceUsd(item.markPriceUsd, 5)}</td>
                      <td className={`num ${rateCls}`}>{fmtSignedPct(ann, 2)}</td>
                      <td className="num">{fmtCompactUsd(item.openInterestUsd)}</td>
                    </tr>
                  );
                })}
              </tbody>
              {fundingOi.totalOpenInterestUsd !== null ? (
                <tfoot>
                  <tr>
                    <td>有效 OI 合计（{fundingOi.validCount}/{fundingOi.totalCount} 所）</td>
                    <td className="num">—</td>
                    <td className="num">—</td>
                    <td className="num">{fmtCompactUsd(fundingOi.totalOpenInterestUsd)}</td>
                  </tr>
                </tfoot>
              ) : null}
            </table>
          )}
        </div>
      </section>
    </div>

    {/* 4. 追踪钱包实时库存明细 */}
    <section className="panel capyt-panel" aria-label="追踪钱包实时库存">
      <div className="section-head">
        <div className="capyt-head-stack">
          <h2>核心主力集群实时库存（8 仓）</h2>
          <span className="capyt-meta">仅展示脱敏角色名与短标签（零完整 42 位地址）；休眠分仓收到 ≥0.005 ETH Gas 会触发开砸前兆告警</span>
        </div>
      </div>
      <div className="capyt-table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>角色 / 短标签</th>
              <th className="num">CAP 余额</th>
              <th className="num">现价估值</th>
              <th className="num">ETH Gas</th>
              <th>状态</th>
              <th>追踪备注</th>
            </tr>
          </thead>
          <tbody>
            {coreWallets.map(w => (
              <tr key={w.key} className={w.role === 'staged' || w.role === 'transit' ? 'capyt-row-highlight' : undefined}>
                <td>
                  <strong>{w.roleLabel}</strong>
                  <span className="capyt-tag muted num">{w.addrShort}</span>
                </td>
                <td className="num">{w.capBalance !== null ? `${fmtCompactNum(w.capBalance, 2)} CAP` : missingBalanceLabel}</td>
                <td className="num">{fmtCompactUsd(w.capValueUsd)}</td>
                <td className="num">{fmtEth(w.ethBalance)}</td>
                <td>{walletGasBadge(w)}</td>
                <td className="capyt-note-text">{w.note}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {otherWallets.length > 0 ? <>
        <div className="capyt-subtable-head">
          <h3>交易所路由与同期观察区（3 仓 · 不计入核心待充合计）</h3>
        </div>
        <div className="capyt-table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>角色 / 短标签</th>
                <th className="num">CAP 余额</th>
                <th className="num">现价估值</th>
                <th className="num">ETH Gas</th>
                <th>类型</th>
                <th>说明</th>
              </tr>
            </thead>
            <tbody>
              {otherWallets.map(w => (
                <tr key={w.key}>
                  <td>
                    <strong>{w.roleLabel}</strong>
                    <span className="capyt-tag muted num">{w.addrShort}</span>
                  </td>
                  <td className="num">{w.capBalance !== null ? `${fmtCompactNum(w.capBalance, 2)} CAP` : missingBalanceLabel}</td>
                  <td className="num">{fmtCompactUsd(w.capValueUsd)}</td>
                  <td className="num">{fmtEth(w.ethBalance)}</td>
                  <td>{walletGasBadge(w)}</td>
                  <td className="capyt-note-text">{w.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </> : null}
    </section>

    {/* 5. 历史 5 轮暴跌对比 & 本轮链上异动流向 */}
    <div className="capyt-two-col">
      <section className="panel capyt-panel" aria-label="历史暴跌波段对比">
        <div className="section-head">
          <div className="capyt-head-stack">
            <h2>历史 5 轮向 Upbit 充币与砸盘对比</h2>
            <span className="capyt-meta">用于判断本轮充币进度与通道铺开度是否逼近历史砸盘区间</span>
          </div>
        </div>
        <div className="capyt-table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>轮次 / 窗口</th>
                <th className="num">充入 Upbit</th>
                <th className="num">启用通道</th>
                <th>行情结果</th>
              </tr>
            </thead>
            <tbody>
              {historicalWaves.map(w => (
                <tr key={w.id}>
                  <td>
                    <strong>{w.label}</strong>
                    <span className="capyt-cell-sub">{w.windowText}</span>
                  </td>
                  <td className="num">{fmtCompactNum(w.depositedCap, 2)} CAP</td>
                  <td className="num">{w.upbitChannels} 条</td>
                  <td className="capyt-note-text">{w.outcome}</td>
                </tr>
              ))}
              <tr className="capyt-row-highlight">
                <td>
                  <strong>本轮实时 · 进行中</strong>
                  <span className="capyt-cell-sub">12/18 至今</span>
                </td>
                <td className="num">
                  {fmtCompactNum(progress.depositedCap, 2)} CAP
                  {!progress.ledgerComplete ? '（下限）' : ''}
                </td>
                <td className="num">{progress.activeChannels} 条</td>
                <td className="capyt-note-text">
                  已达 12/17 砸盘量 {fmtPct(progress.progressVsDec17Pct, 1)}（{progress.depositTxCount} 笔）
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel capyt-panel" aria-label="本轮链上异动流向">
        <div className="section-head">
          <div className="capyt-head-stack">
            <h2>本轮链上异动流向</h2>
            <span className="capyt-meta">记录锚点区块 #{progress.anchorBlock} 之后扫描到的充币、Safe 转出、Bybit 提币与热钱包外部大额流向</span>
          </div>
        </div>
        <div className="capyt-table-wrap">
          {recentEvents.length === 0 ? (
            <TableEmpty>锚点区块 #{progress.anchorBlock} 之后暂未扫到新增大额链上异动</TableEmpty>
          ) : (
            <table className="data">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>类型</th>
                  <th className="num">数量</th>
                  <th>流向</th>
                  <th className="num">区块 / 交易</th>
                </tr>
              </thead>
              <tbody>
                {recentEvents.map(ev => {
                  const meta = flowKindMeta(ev.kind);
                  return (
                    <tr key={`${ev.eventId}:${ev.kind}`}>
                      <td className="num">{fmtDateTime(ev.at)}</td>
                      <td>
                        <span className={`capyt-badge ${meta.tone}`}>{meta.label}</span>
                        {ev.viaTwoHop ? <span className="capyt-tag warn">两跳发现</span> : null}
                      </td>
                      <td className="num">
                        <strong>{fmtCompactNum(ev.amountCap, 2)} CAP</strong>
                        {ev.amountUsd !== null ? <span className="capyt-cell-sub">{fmtCompactUsd(ev.amountUsd)}</span> : null}
                      </td>
                      <td className="capyt-note-text">{ev.srcLabel} → {ev.dstLabel}</td>
                      <td className="num">
                        #{ev.blockNumber}
                        <span className="capyt-cell-sub">{ev.txShort}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  </>;
}
