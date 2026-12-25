// 策略 5C：跨链借贷健康度（HyperEVM HyperLend E-Mode / Ethereum & Arbitrum Aave v3 HF）、
// 同账号 HyperCore `Spot USDC` 热备盾水位条与 `Spot -> Perp`（`usdClassTransfer`）秒级补保提醒面板。
// 严守 docs/frontend.md 与 L218 / L219 / L228：
// - 全部数据仅经后端只读接口 `/api/asset/spot-shield`（及 `/api/asset/ledger` 快照）获取，浏览器零外部 RPC 直连；
// - 零内联 `style=` 属性（水位条使用原生 `<progress>` 与语义化 CSS 类名，严格兼容生产 CSP `style-src 'self'`）；
// - 严格区分「数据源不可用/陈旧（fail-closed）」与「零持仓/无负债」，断源保持的告警显式标注 L228 锁定态。
import { ArrowRightLeft, ChevronRight, RefreshCw, ShieldAlert, ShieldCheck, TriangleAlert } from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api.ts';
import { StatePanel } from '../StateViews.tsx';
import { readFailure } from '../live-resource.ts';
import { useLiveResource } from '../use-live-resource.ts';
import type {
  ActiveSpotShieldAlertView,
  AssetSpotShieldView,
  LendingMarketHealthView,
  SpotShieldAccountView,
} from '../../../src/asset/views.ts';
import { money, stamp } from './asset-format.ts';

const SPOT_SHIELD_PATH = '/api/asset/spot-shield';
const SPOT_SHIELD_POLL_MS = 30_000;
const SPOT_SHIELD_TIMEOUT_MS = 25_000;
/** 水位条满刻度对应空头名义额 20%（5% 红线 = 1/4 处，7% 恢复线 = 35%，12% 理想热备 = 60%）。 */
const SHIELD_METER_MAX_PCT = 20;

function statusBadgeMeta(status: AssetSpotShieldView['overallStatus'] | SpotShieldAccountView['overallStatus']): {
  readonly label: string;
  readonly className: string;
} {
  switch (status) {
    case 'critical':
      return { label: 'P0 紧急补保', className: 'status shield-badge-critical' };
    case 'warning':
      return { label: 'P1 预警关注', className: 'status amber' };
    case 'degraded':
      return { label: '部分断源 · Fail-Closed', className: 'status amber' };
    case 'healthy':
      return { label: '双层护盾健康', className: 'status live' };
    default:
      return { label: '待绑定 0x 账户', className: 'status' };
  }
}

function hfBadgeMeta(tone: LendingMarketHealthView['hfTone']): { readonly text: string; readonly className: string } {
  switch (tone) {
    case 'danger':
      return { text: '危险 <1.18', className: 'status shield-badge-critical' };
    case 'watch':
      return { text: '观察 <1.25', className: 'status amber' };
    case 'ample':
      return { text: '充裕 >1.55', className: 'status live' };
    case 'healthy':
      return { text: '健康', className: 'status live' };
    case 'no_debt':
      return { text: '无负债', className: 'status' };
    default:
      return { text: '数据源不可用', className: 'status amber' };
  }
}

function shieldToneClass(tone: SpotShieldAccountView['hyperCore']['spotShieldTone']): string {
  if (tone === 'danger') return 'danger';
  if (tone === 'watch' || tone === 'unavailable') return 'warn';
  if (tone === 'ample' || tone === 'healthy') return 'good';
  return 'idle';
}

function formatSignedHype(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${money(value, 2)} HYPE`;
}

/**
 * 资产总览右侧栏紧凑摘要卡片：不额外发起首屏请求，直接消费 `/api/asset/ledger` 已附带的 `spotShield` 快照，
 * 支持一键直达「跨链热备盾」完整监控视图或前往连接 `0x` 地址。
 */
export const SpotShieldOverviewCard = memo(function SpotShieldOverviewCard({
  spotShield,
  hasAddressConfigured,
  onOpenShield,
  onOpenConnections,
}: {
  spotShield: AssetSpotShieldView | null | undefined;
  hasAddressConfigured: boolean;
  onOpenShield: () => void;
  onOpenConnections: () => void;
}) {
  const accounts = spotShield?.accounts ?? [];
  const badge = statusBadgeMeta(
    spotShield ? spotShield.overallStatus : (hasAddressConfigured ? 'healthy' : 'idle'),
  );
  const topUrgent = accounts.find(a => a.spotToPerp.needed || a.activeAlerts.length > 0) ?? accounts[0] ?? null;

  return (
    <section className="panel spot-shield-overview" aria-label="跨链借贷与热备盾摘要">
      <div className="panel-h">
        <h2>跨链借贷 &amp; Spot 热备盾</h2>
        <span className={badge.className}>{badge.label}</span>
      </div>
      <div className="spot-shield-overview-body">
        {topUrgent ? (
          <>
            {topUrgent.spotToPerp.needed ? (
              <div className={'spot-shield-callout ' + (topUrgent.spotToPerp.urgency === 'critical' || topUrgent.spotToPerp.urgency === 'depleted' ? 'critical' : 'warn')} role="status">
                <ArrowRightLeft size={15} aria-hidden="true" />
                <div>
                  <strong>
                    {topUrgent.name}（尾号 {topUrgent.addressTail}）· L1 Spot -&gt; Perp 秒级补保建议 $ {money(topUrgent.spotToPerp.recommendedTransferUsd, 0)}
                  </strong>
                  <p>{topUrgent.spotToPerp.actionText}</p>
                </div>
              </div>
            ) : null}
            {accounts.map(acc => {
              const ratio = acc.hyperCore.spotShieldRatioPct;
              const progressVal = ratio === null ? 0 : Math.max(0, Math.min(SHIELD_METER_MAX_PCT, ratio));
              const lowestDebtMarket = acc.lendingMarkets
                .filter(m => m.status === 'ok' && m.hasDebt && m.healthFactor !== null)
                .sort((a, b) => (a.healthFactor ?? 999) - (b.healthFactor ?? 999))[0] ?? null;
              return (
                <div className="spot-shield-mini-row" key={acc.accountId}>
                  <div className="spot-shield-mini-head">
                    <strong>{acc.name} <small>尾号 {acc.addressTail}</small></strong>
                    <span>
                      {acc.hyperCore.status !== 'ok'
                        ? 'HyperCore 未就绪'
                        : ratio === null
                          ? `Spot $ ${money(acc.hyperCore.availableSpotUsdc ?? 0, 0)} · 无空单`
                          : `热备 ${ratio.toFixed(1)}%（$ ${money(acc.hyperCore.availableSpotUsdc ?? 0, 0)}）`}
                    </span>
                  </div>
                  <progress
                    className={'spot-shield-meter ' + shieldToneClass(acc.hyperCore.spotShieldTone)}
                    max={SHIELD_METER_MAX_PCT}
                    value={progressVal}
                    aria-label={`${acc.name} Spot USDC 热备水位`}
                  />
                  <div className="spot-shield-mini-meta">
                    <span>
                      空腿缓冲：{acc.hyperCore.status !== 'ok'
                        ? '不可用'
                        : acc.hyperCore.tightestShortLeg?.liqBufferPct !== null && acc.hyperCore.tightestShortLeg
                          ? `${acc.hyperCore.tightestShortLeg.coin} +${acc.hyperCore.tightestShortLeg.liqBufferPct.toFixed(1)}%`
                          : '无强平线'}
                    </span>
                    <span>
                      最低 HF：{!acc.allSourcesFresh && !lowestDebtMarket
                        ? '部分断源'
                        : lowestDebtMarket
                          ? `${lowestDebtMarket.label.replace(' Aave v3', '').replace('HyperEVM ', '')} ${lowestDebtMarket.healthFactor!.toFixed(2)}`
                          : '无链上负债'}
                    </span>
                  </div>
                </div>
              );
            })}
          </>
        ) : (
          <p className="help">
            {hasAddressConfigured
              ? '已检测到 Hyperliquid / EVM 只读地址，进入热备盾面板即可实时拉取 HyperLend E-Mode、Aave v3 HF 与同账号 Spot USDC 秒级补保水位。'
              : '联动监控 HyperEVM HyperLend（kHYPE/WHYPE E-Mode 同币负债内生对冲）、Ethereum/Arbitrum Aave v3 HF 与同 0x 账号 HyperCore Spot USDC 热备盾（L1 <10% 秒级补保 / Spot <5% / HF <1.18）。'}
          </p>
        )}
        <div className="spot-shield-overview-actions">
          <button type="button" className="button" onClick={onOpenShield}>
            <span>打开热备盾监控</span>
            <ChevronRight size={14} aria-hidden="true" />
          </button>
          {!hasAddressConfigured ? (
            <button type="button" className="text-button" onClick={onOpenConnections}>连接 Hyperliquid / EVM 地址</button>
          ) : null}
        </div>
      </div>
    </section>
  );
});

/**
 * 「跨链热备盾」完整子页视图：轮询 `GET /api/asset/spot-shield` 并支持手动立即核验（`?refresh=1`）。
 */
export function AssetSpotShieldPanel({
  generation,
  initialData,
  onConnect,
  onExpired,
}: {
  generation: string;
  initialData?: AssetSpotShieldView | null;
  onConnect: () => void;
  onExpired: () => void;
}) {
  const resource = useLiveResource<AssetSpotShieldView>(SPOT_SHIELD_PATH, {
    intervalMs: SPOT_SHIELD_POLL_MS,
    timeoutMs: SPOT_SHIELD_TIMEOUT_MS,
    enabled: Boolean(generation),
    onExpired,
  });

  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const refreshingRef = useRef(false);
  const mountedRef = useRef(true);
  const activeGenRef = useRef(generation);
  activeGenRef.current = generation;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const manualRefresh = useCallback(async () => {
    if (refreshingRef.current || !generation) return;
    refreshingRef.current = true;
    setRefreshing(true);
    setRefreshError('');
    const expectedGen = generation;
    try {
      const next = await api<AssetSpotShieldView>(`${SPOT_SHIELD_PATH}?refresh=1`, {
        timeoutMs: SPOT_SHIELD_TIMEOUT_MS,
      });
      if (!mountedRef.current || activeGenRef.current !== expectedGen) return;
      if (next && typeof next === 'object' && next.generation === expectedGen) {
        resource.commit(next);
      } else {
        void resource.refresh();
      }
    } catch (reason) {
      if (!mountedRef.current || activeGenRef.current !== expectedGen) return;
      if (reason instanceof ApiError && reason.status === 401) {
        onExpired();
        return;
      }
      setRefreshError(reason instanceof Error ? reason.message : '热备盾巡检刷新失败');
    } finally {
      refreshingRef.current = false;
      if (mountedRef.current) setRefreshing(false);
    }
  }, [generation, onExpired, resource]);

  const matchedLive = resource.data && resource.data.generation === generation ? resource.data : null;
  const matchedInitial = initialData && initialData.generation === generation ? initialData : null;
  const view = matchedLive ?? matchedInitial;
  const loadError = readFailure(resource);

  if (!view) {
    return loadError
      ? <StatePanel kind="error" title="读取跨链借贷与热备盾失败" detail={loadError} />
      : <StatePanel kind="loading" title="正在读取跨链借贷健康度与 HyperCore Spot 热备盾…" />;
  }

  const overallBadge = statusBadgeMeta(view.overallStatus);
  const { thresholds } = view;

  return (
    <div className="spot-shield-page">
      <section className="panel spot-shield-header-panel" aria-label="双层热备盾巡检总览">
        <div className="holdings-heading">
          <h2>
            跨链借贷健康度 &amp; HL Spot USDC 热备盾
            <span className="count-chip">{view.configuredAccountCount} 个 0x 账户</span>
          </h2>
          <span className={overallBadge.className}>{overallBadge.label}</span>
          <div className="spot-shield-head-right">
            <span className="help">最近核验：{stamp(view.checkedAt)}</span>
            <button
              type="button"
              className="button"
              disabled={refreshing}
              onClick={() => void manualRefresh()}
            >
              <RefreshCw size={14} className={refreshing ? 'loading-spin' : undefined} aria-hidden="true" />
              <span>{refreshing ? '核验中…' : '立即核验'}</span>
            </button>
          </div>
        </div>
        <div className="spot-shield-thresholds-bar">
          <span>
            <strong>L1 内部秒级补保层</strong>：HL 空腿距强平 &lt; {thresholds.l1CriticalLiqBufferPct}% 高优告警（预警 &lt; {thresholds.l1WarningLiqBufferPct}%，迟滞恢复 &gt;= {thresholds.l1RecoverLiqBufferPct}%）-&gt; 同账号 <code>usdClassTransfer</code>（Spot -&gt; Perp，&lt;1s 零跨链延迟）
          </span>
          <span>
            <strong>L2 跨链热备与 HF 调平层</strong>：Spot USDC 热备 &lt; {thresholds.spotShieldTriggerPct}%（恢复 &gt;= {thresholds.spotShieldRecoverPct}%，基准 {thresholds.spotShieldTargetPct}%）· HyperLend / Aave HF &lt; {thresholds.lendingLowHfTrigger}（恢复 &gt;= {thresholds.lendingLowHfRecover}）或 HF &gt; {thresholds.lendingHighHfTrigger} 缺热备增借（Relay / Across / CCTP）
          </span>
        </div>
        {refreshError || loadError ? (
          <div className="notice" role="alert">
            <TriangleAlert size={15} aria-hidden="true" />
            <div>{refreshError || loadError}（已保留最近一次有效快照；断源期间活跃告警按 L228 保持锁定不误清）</div>
          </div>
        ) : null}
      </section>

      {view.accounts.length === 0 ? (
        <section className="panel spot-shield-empty" aria-label="尚未连接监控地址">
          <StatePanel
            kind="empty"
            title="尚未绑定可监控的 0x 账户"
            detail="请先在「交易所连接」中绑定 Hyperliquid 主账户地址或添加 EVM 钱包观察地址（仅后端只读查询，无需私钥）。绑定同一 0x 地址后，系统将自动合并其 HyperEVM HyperLend E-Mode、Ethereum/Arbitrum Aave v3 HF 与 HyperCore Spot USDC 热备盾。"
          >
            <p>
              <button type="button" className="button primary" onClick={onConnect}>前往连接 Hyperliquid / EVM 地址</button>
            </p>
          </StatePanel>
        </section>
      ) : (
        view.accounts.map(account => (
          <SpotShieldAccountCard key={account.accountId} account={account} />
        ))
      )}
    </div>
  );
}

const SpotShieldAccountCard = memo(function SpotShieldAccountCard({ account }: { account: SpotShieldAccountView }) {
  const badge = statusBadgeMeta(account.overallStatus);
  const { hyperCore, spotToPerp, hypeDelta } = account;
  const ratio = hyperCore.spotShieldRatioPct;
  const meterVal = ratio === null ? 0 : Math.max(0, Math.min(SHIELD_METER_MAX_PCT, ratio));

  return (
    <section className="panel spot-shield-account" aria-label={`${account.name} 跨链热备盾详情`}>
      <div className="holdings-heading">
        <h2>
          {account.name}
          <span className="count-chip">尾号 {account.addressTail}</span>
        </h2>
        <span className="help">来源：{account.sources.join(' + ')}</span>
        <span className={badge.className + ' spot-shield-badge-right'}>{badge.label}</span>
      </div>

      {!account.allSourcesFresh ? (
        <div className="spot-shield-banner warn" role="alert">
          <TriangleAlert size={16} aria-hidden="true" />
          <div>
            <strong>数据源部分不可用（Fail-Closed 保护生效，不按零风险放行）</strong>
            <p>{account.degradedReasons.join('；')}</p>
          </div>
        </div>
      ) : null}

      {spotToPerp.needed ? (
        <div
          className={'spot-shield-banner ' + (spotToPerp.urgency === 'critical' || spotToPerp.urgency === 'depleted' ? 'critical' : 'warn')}
          role="alert"
        >
          <ArrowRightLeft size={16} aria-hidden="true" />
          <div>
            <strong>
              L1 内部 Spot -&gt; Perp 秒级补保提醒：建议立即划转 $ {money(spotToPerp.recommendedTransferUsd, 0)} USDC
              {spotToPerp.shortfallUsd > 0 ? `（另有跨链缺口 $ ${money(spotToPerp.shortfallUsd, 0)}）` : '（零跨链延迟，<1 秒覆盖）'}
            </strong>
            <p>{spotToPerp.actionText}</p>
          </div>
        </div>
      ) : null}

      {account.activeAlerts.length > 0 ? (
        <div className="spot-shield-alerts-list" role="region" aria-label={`${account.name} 活跃告警`}>
          {account.activeAlerts.map(alert => (
            <AlertItem key={alert.ruleId} alert={alert} />
          ))}
        </div>
      ) : null}

      <div className="spot-shield-grid">
        {/* 左卡：HyperCore Spot USDC 热备盾水位条与永续空腿缓冲 */}
        <div className="spot-shield-subcard">
          <div className="spot-shield-subhead">
            <h3>HyperCore Spot USDC 热备盾</h3>
            <span className={'status ' + (hyperCore.status !== 'ok' ? 'amber' : hyperCore.spotShieldTone === 'danger' ? 'shield-badge-critical' : hyperCore.spotShieldTone === 'watch' ? 'amber' : 'live')}>
              {hyperCore.status !== 'ok'
                ? '数据源不可用'
                : ratio === null
                  ? '当前无永续空单'
                  : `热备率 ${ratio.toFixed(2)}%`}
            </span>
          </div>

          <div className="spot-shield-meter-box">
            <div className="spot-shield-meter-labels">
              <span>
                可用 Spot USDC：
                <strong>{hyperCore.availableSpotUsdc !== null ? `$ ${money(hyperCore.availableSpotUsdc)}` : '—'}</strong>
              </span>
              <span>
                空头总名义额：
                <strong>{hyperCore.totalShortNotionalUsd !== null ? `$ ${money(hyperCore.totalShortNotionalUsd)}` : '—'}</strong>
              </span>
            </div>
            <progress
              className={'spot-shield-meter ' + shieldToneClass(hyperCore.spotShieldTone)}
              max={SHIELD_METER_MAX_PCT}
              value={meterVal}
              aria-label="HyperCore Spot USDC 占永续空头名义额百分比水位"
            />
            <div className="spot-shield-meter-scale">
              <span>0%</span>
              <span className="warn-text">5% 触发线</span>
              <span>7% 恢复线</span>
              <span className="good-text">12% 理想热备</span>
              <span>20%+</span>
            </div>
          </div>

          <div className="spot-shield-kpis">
            <div>
              <small>永续合约净值</small>
              <strong>{hyperCore.perpAccountValueUsd !== null ? `$ ${money(hyperCore.perpAccountValueUsd)}` : '—'}</strong>
            </div>
            <div>
              <small>最紧空腿距强平</small>
              <strong className={hyperCore.tightestShortLeg && (hyperCore.tightestShortLeg.liqBufferPct ?? 100) < 12 ? 'warn-text' : undefined}>
                {hyperCore.status !== 'ok'
                  ? '—'
                  : hyperCore.tightestShortLeg && hyperCore.tightestShortLeg.liqBufferPct !== null
                    ? `${hyperCore.tightestShortLeg.coin} +${hyperCore.tightestShortLeg.liqBufferPct.toFixed(2)}%`
                    : '安全 / 无强平价'}
              </strong>
            </div>
            <div>
              <small>补至 12% 基准需跨链</small>
              <strong>{hyperCore.status === 'ok' ? `$ ${money(hyperCore.replenishToTarget12PctUsd, 0)}` : '—'}</strong>
            </div>
          </div>
        </div>

        {/* 右卡：HyperLend E-Mode 同币种负债内生对冲与净 HYPE Delta */}
        <div className="spot-shield-subcard">
          <div className="spot-shield-subhead">
            <h3>HyperLend E-Mode 同币负债内生对冲</h3>
            <span className={'status ' + (hypeDelta.status !== 'ok' ? 'amber' : hypeDelta.isCorrelatedEModeLoop ? 'live' : '')}>
              {hypeDelta.status !== 'ok'
                ? '链上不可用'
                : hypeDelta.isCorrelatedEModeLoop
                  ? `内生抵消 ${(hypeDelta.internalDebtHedgeRatioPct ?? 0).toFixed(1)}%`
                  : hypeDelta.eModeActive
                    ? 'E-Mode 已开启'
                    : '常规模式'}
            </span>
          </div>
          <p className="help spot-shield-delta-summary">{hypeDelta.summaryText}</p>
          <div className="spot-shield-kpis">
            <div>
              <small>抵押折合 HYPE 多头</small>
              <strong>{formatSignedHype(hypeDelta.grossLendingHypeLong)}</strong>
            </div>
            <div>
              <small>同币 WHYPE 负债抵消</small>
              <strong>
                {hypeDelta.grossLendingHypeDebt !== null ? `-${money(hypeDelta.grossLendingHypeDebt, 2)} HYPE` : '—'}
              </strong>
            </div>
            <div>
              <small>链上净 HYPE Delta</small>
              <strong>{formatSignedHype(hypeDelta.netLendingHypeDelta)}</strong>
            </div>
            <div>
              <small>合并总净多（含现货/质押）</small>
              <strong>{formatSignedHype(hypeDelta.consolidatedLongHype)}</strong>
            </div>
            <div>
              <small>HL 永续 HYPE 空单</small>
              <strong>{formatSignedHype(hypeDelta.hlPerpHypeSigned)}</strong>
            </div>
            <div>
              <small>空单对净敞口覆盖率</small>
              <strong className={hypeDelta.perpHedgeMatchPct !== null && hypeDelta.perpHedgeMatchPct >= 95 && hypeDelta.perpHedgeMatchPct <= 105 ? 'good-text' : undefined}>
                {hypeDelta.perpHedgeMatchPct !== null ? `${hypeDelta.perpHedgeMatchPct.toFixed(2)}%` : '—'}
              </strong>
            </div>
          </div>
        </div>
      </div>

      {/* 三链借贷池（HyperEVM 999 / Ethereum 1 / Arbitrum 42161）HF 矩阵 */}
      <div className="spot-shield-lending-grid" role="region" aria-label="跨链借贷协议健康度">
        {account.lendingMarkets.map(market => {
          const hfBadge = hfBadgeMeta(market.hfTone);
          return (
            <article className="spot-shield-lending-card" key={market.protocolKey}>
              <div className="spot-shield-subhead">
                <h4>
                  {market.label}
                  <small>Chain {market.chainId}{market.eModeActive ? ' · E-Mode' : ''}</small>
                </h4>
                <span className={hfBadge.className}>{hfBadge.text}</span>
              </div>
              <div className="spot-shield-hf-hero">
                <span>Health Factor</span>
                <strong className={market.hfTone === 'danger' ? 'error-text' : market.hfTone === 'watch' ? 'warn-text' : market.hfTone === 'healthy' || market.hfTone === 'ample' ? 'good-text' : undefined}>
                  {market.status !== 'ok'
                    ? '不可用'
                    : !market.hasDebt || market.healthFactor === null
                      ? (market.hasPosition ? '∞（无债）' : '无仓位')
                      : market.healthFactor.toFixed(3)}
                </strong>
              </div>
              {market.status !== 'ok' ? (
                <p className="error-text">{market.errorMessage ?? 'RPC 读取失败，未按安全值放行'}</p>
              ) : (
                <div className="spot-shield-lending-rows">
                  <div><span>总抵押 / 总债务</span><b>$ {money(market.totalCollateralUsd ?? 0, 0)} / $ {money(market.totalDebtUsd ?? 0, 0)}</b></div>
                  <div><span>LTV / 清算阈值</span><b>{(market.ltvPct ?? 0).toFixed(1)}% / {(market.liquidationThresholdPct ?? 0).toFixed(1)}%</b></div>
                  {market.repayToRestoreHf125Usd > 0 ? (
                    <div><span>恢复 HF&gt;=1.25 需直还</span><b className="warn-text">$ {money(market.repayToRestoreHf125Usd, 0)}</b></div>
                  ) : (
                    <div><span>安全可增借 (HF&gt;=1.35)</span><b>$ {money(market.safeAdditionalBorrowToHf135Usd, 0)}</b></div>
                  )}
                </div>
              )}
            </article>
          );
        })}
      </div>

      {/* HyperCore 永续空腿距强平价明细表（移动端独立横向滚动不撑破视口） */}
      {hyperCore.shortLegs.length > 0 ? (
        <div className="spot-shield-table-section">
          <h3 className="spot-shield-section-title">HyperCore 永续空头对冲腿强平缓冲明细</h3>
          <div data-slot="table-container">
            <table data-slot="table">
              <thead data-slot="table-header">
                <tr data-slot="table-row">
                  <th data-slot="table-head">标的</th>
                  <th data-slot="table-head">模式</th>
                  <th data-slot="table-head" className="numeric">空头数量</th>
                  <th data-slot="table-head" className="numeric">名义价值 / USD</th>
                  <th data-slot="table-head" className="numeric">标记价</th>
                  <th data-slot="table-head" className="numeric">强平价 (liqPx)</th>
                  <th data-slot="table-head" className="numeric">距强平缓冲</th>
                </tr>
              </thead>
              <tbody data-slot="table-body">
                {hyperCore.shortLegs.map(leg => {
                  const buf = leg.liqBufferPct;
                  const bufClass = buf !== null && buf < 10
                    ? 'error-text'
                    : buf !== null && buf < 15
                      ? 'warn-text'
                      : 'good-text';
                  return (
                    <tr data-slot="table-row" key={`${leg.coin}:${leg.marginMode}`}>
                      <td data-slot="table-cell"><strong>{leg.coin}</strong></td>
                      <td data-slot="table-cell">{leg.marginMode === 'isolated' ? '逐仓' : '全仓'}{leg.leverage ? ` ${leg.leverage}x` : ''}</td>
                      <td data-slot="table-cell" className="numeric">{money(leg.szi, 4)}</td>
                      <td data-slot="table-cell" className="numeric">$ {money(leg.notionalUsd)}</td>
                      <td data-slot="table-cell" className="numeric">{leg.markPx !== null ? money(leg.markPx, 4) : '—'}</td>
                      <td data-slot="table-cell" className="numeric">{leg.liquidationPx !== null ? money(leg.liquidationPx, 4) : '无强平价'}</td>
                      <td data-slot="table-cell" className={'numeric ' + bufClass}>
                        {buf !== null ? `+${buf.toFixed(2)}%` : '∞'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {account.crossChainAdvisories.length > 0 ? (
        <div className="spot-shield-advisories">
          <h4><ShieldCheck size={14} aria-hidden="true" /> 跨链借还与 Relay / Across / CCTP 调平建议</h4>
          <ul>
            {account.crossChainAdvisories.map((item, idx) => (
              <li key={idx}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
});

function AlertItem({ alert }: { alert: ActiveSpotShieldAlertView }) {
  return (
    <div className={'spot-shield-alert-item ' + (alert.tone === 'critical' ? 'critical' : 'warn')} role="alert">
      <ShieldAlert size={15} aria-hidden="true" />
      <div>
        <div className="spot-shield-alert-head">
          <strong>[{alert.tier} · {alert.severity}] {alert.title}</strong>
          {alert.heldDuringOutage ? <span className="status amber">断源保持 · L228</span> : null}
        </div>
        <p>{alert.detail}</p>
        <p className="spot-shield-alert-action">{alert.actionText}</p>
      </div>
    </div>
  );
}
