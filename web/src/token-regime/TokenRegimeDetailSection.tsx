// 区域三：单币四维详情与叠图复盘（研判结论卡、三联同步叠图与 2×2 四维明细卡片）。
import type { FormEvent } from 'react';
import { shortHex, type TokenRegimeChainId } from '../../../src/token-regime/contracts.ts';
import type {
  DetailTimeRange,
  PerpHistoryInterval,
  TokenRegimeDetailView,
} from '../../../src/token-regime/types.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import {
  chainShortName,
  fmtCompactCoins,
  fmtCompactUsd,
  fmtDateTime,
  fmtDurationSince,
  fmtFunding8h,
  fmtPrice,
  fmtSignedPct,
  REGIME_PHASE_META,
  type AddressTagDraft,
  type UnlockEventDraft,
} from './token-regime-form.ts';
import { signTone, type NoticeState } from './shared.ts';
import { TokenRegimeOnchainCard } from './TokenRegimeOnchainCard.tsx';
import { TokenRegimeTriplePlot } from './TokenRegimeTriplePlot.tsx';
import { TokenRegimeValuationCard } from './TokenRegimeValuationCard.tsx';

interface Props {
  detail: TokenRegimeDetailView | null | undefined;
  detailFailure: string | null;
  detailStale: boolean;
  resuming: boolean;
  now: number;
  storageAvailable: boolean;
  detailRange: DetailTimeRange;
  detailInterval: PerpHistoryInterval;
  onChangeRange: (range: DetailTimeRange) => void;
  onChangeInterval: (interval: PerpHistoryInterval) => void;
  onRetryDetail: () => void;
  tagDraft: AddressTagDraft;
  onChangeTagDraft: (next: AddressTagDraft) => void;
  tagSaving: boolean;
  deletingTagKey: string | null;
  tagNotice: NoticeState;
  onSaveTag: (event: FormEvent) => void;
  onDeleteTag: (chainId: TokenRegimeChainId, address: string, tokenId: string | null) => void;
  unlockDraft: UnlockEventDraft;
  onChangeUnlockDraft: (next: UnlockEventDraft) => void;
  unlockSaving: boolean;
  deletingUnlockId: string | null;
  unlockNotice: NoticeState;
  onSaveUnlock: (event: FormEvent) => void;
  onDeleteUnlock: (id: string) => void;
}

export function TokenRegimeDetailSection({
  detail,
  detailFailure,
  detailStale,
  resuming,
  now,
  storageAvailable,
  detailRange,
  detailInterval,
  onChangeRange,
  onChangeInterval,
  onRetryDetail,
  tagDraft,
  onChangeTagDraft,
  tagSaving,
  deletingTagKey,
  tagNotice,
  onSaveTag,
  onDeleteTag,
  unlockDraft,
  onChangeUnlockDraft,
  unlockSaving,
  deletingUnlockId,
  unlockNotice,
  onSaveUnlock,
  onDeleteUnlock,
}: Props) {
  return (
    <section className="token-regime-detail-section" aria-label="单币四维详情与叠图复盘">
      {!detail ? (
        detailFailure !== null ? (
          <StatePanel
            kind="error"
            title="读取单币详情失败"
            detail={detailFailure}
          >
            <button type="button" className="button primary" onClick={onRetryDetail}>重试</button>
          </StatePanel>
        ) : (
          <StatePanel kind="loading" title="正在加载单币四维详情…" />
        )
      ) : (
        <>
          {detailStale && !resuming ? (
            <Callout tone="warning" action={{ label: '重读详情', onClick: onRetryDetail }}>
              {detailFailure !== null ? `详情失联（${detailFailure}）` : '正在核对详情'}。上次详情快照 {fmtDateTime(detail.generatedAt)}，以下研判仅供历史复盘。
            </Callout>
          ) : null}

          {/* 顶部研判结论卡 */}
          <div className="panel token-regime-panel">
            <div className="token-regime-verdict-head">
              <div className="token-regime-verdict-title">
                <h2>区域三 · {detail.token.symbol} 四维研判与叠图复盘</h2>
                <span className={`token-regime-badge token-regime-badge-lg ${REGIME_PHASE_META[detail.token.regime].tone}`}>
                  {REGIME_PHASE_META[detail.token.regime].label}
                </span>
                <span className="token-regime-pill muted">
                  {fmtDurationSince(detail.token.regimeSince, detailStale ? detail.generatedAt : now)}
                </span>
              </div>
              <div className="token-regime-verdict-price mono">
                <span>{detailStale ? '快照价格' : '现价'} {fmtPrice(detail.token.price)}</span>
                <span className={signTone(detail.token.change24hPct)}>24h {fmtSignedPct(detail.token.change24hPct, 2)}</span>
              </div>
            </div>

            <p className="token-regime-sub">{REGIME_PHASE_META[detail.token.regime].description}</p>

            <ul className="token-regime-evidence-list">
              {detail.token.evidences.map(ev => (
                <li key={ev.id} className={`token-regime-evidence-item ${ev.stance}`}>
                  <span className={`token-regime-badge ${ev.stance === 'supporting' ? 'ok' : ev.stance === 'conflicting' ? 'warning' : 'muted'}`}>
                    {ev.stance === 'supporting' ? '支持证据' : ev.stance === 'conflicting' ? '冲突保留' : '中性说明'}
                  </span>
                  <span>{ev.summary}</span>
                </li>
              ))}
            </ul>

            {detail.regimeHistory.length > 0 ? (
              <div className="token-regime-timeline">
                <span className="token-regime-meta">阶段切换历史：</span>
                <div className="token-regime-chip-row">
                  {detail.regimeHistory.slice(0, 6).map((h, i) => (
                    <span key={h.id ?? i} className="token-regime-pill muted">
                      {fmtDateTime(h.switchedAt)} · {REGIME_PHASE_META[h.fromRegime].shortLabel} → {REGIME_PHASE_META[h.toRegime].shortLabel}
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
          </div>

          <TokenRegimeTriplePlot
            detail={detail}
            detailRange={detailRange}
            detailInterval={detailInterval}
            onChangeRange={onChangeRange}
            onChangeInterval={onChangeInterval}
          />

          {/* 2×2 四维明细卡片 */}
          <div className="token-regime-two-col">
            <PerpDetailsCard detail={detail} detailStale={detailStale} />

            <TokenRegimeOnchainCard
              detail={detail}
              detailStale={detailStale}
              storageAvailable={storageAvailable}
              tagDraft={tagDraft}
              onChangeTagDraft={onChangeTagDraft}
              tagSaving={tagSaving}
              deletingTagKey={deletingTagKey}
              tagNotice={tagNotice}
              onSaveTag={onSaveTag}
              onDeleteTag={onDeleteTag}
            />

            <DexPressureCard detail={detail} />

            <TokenRegimeValuationCard
              detail={detail}
              storageAvailable={storageAvailable}
              unlockDraft={unlockDraft}
              onChangeUnlockDraft={onChangeUnlockDraft}
              unlockSaving={unlockSaving}
              deletingUnlockId={deletingUnlockId}
              unlockNotice={unlockNotice}
              onSaveUnlock={onSaveUnlock}
              onDeleteUnlock={onDeleteUnlock}
            />
          </div>
        </>
      )}
    </section>
  );
}

function PerpDetailsCard({ detail, detailStale }: { detail: TokenRegimeDetailView; detailStale: boolean }) {
  return (
    <div className="panel token-regime-panel">
      <div className="section-head">
        <h3>a) 衍生品明细（多所费率与按币 OI 覆盖）</h3>
        <span className="token-regime-meta">同集合：{detail.token.oiSharedVenues.join('+') || '—'}</span>
      </div>
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>交易所</th>
              <th>状态</th>
              <th>最新 1h OI 桶起点</th>
              <th>按币 OI</th>
              <th>1h / 4h / 24h OI</th>
            </tr>
          </thead>
          <tbody>
            {detail.perpVenueCoverage.map(vc => (
              <tr key={vc.exchange}>
                <td><strong>{vc.exchange}</strong></td>
                <td>
                  <span className={`token-regime-badge ${!detailStale && vc.available ? 'ok' : 'muted'}`} title={vc.error ?? undefined}>
                    {detailStale ? '待核实' : vc.available ? '可用' : (vc.error ? '降级' : '无数据')}
                  </span>
                </td>
                <td className="mono">{fmtDateTime(vc.lastBarAt)}</td>
                <td className="mono">{fmtCompactCoins(vc.oiCoin)}</td>
                <td className="mono">
                  <span className={signTone(vc.oiChange1hPct)}>{fmtSignedPct(vc.oiChange1hPct, 1)}</span>
                  {' / '}
                  <span className={signTone(vc.oiChange4hPct)}>{fmtSignedPct(vc.oiChange4hPct, 1)}</span>
                  {' / '}
                  <span className={signTone(vc.oiChange24hPct)}>{fmtSignedPct(vc.oiChange24hPct, 1)}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>交易所</th>
              <th>{detailStale ? '快照价格' : '现价'}</th>
              <th>8h 费率</th>
              <th>年化费率</th>
              <th>计费周期 / 来源</th>
              <th>费率时间</th>
              <th>按币 OI</th>
            </tr>
          </thead>
          <tbody>
            {detail.perpQuotes.length === 0 ? (
              <tr><td colSpan={7}><TableEmpty>暂无实时永续报价</TableEmpty></td></tr>
            ) : (
              detail.perpQuotes.map(q => (
                <tr key={`${q.exchange}:${q.symbol}`}>
                  <td><strong>{q.exchange}</strong></td>
                  <td className="mono">{fmtPrice(q.price)}</td>
                  <td className={`mono ${signTone(q.fundingRate8h)}`}>{fmtFunding8h(q.fundingRate8h)}</td>
                  <td className={`mono ${signTone(q.fundingAnnualizedPct)}`}>{fmtSignedPct(q.fundingAnnualizedPct, 1)}</td>
                  <td>{q.fundingIntervalHours ? `${q.fundingIntervalHours}h` : '未知'} · {q.fundingSource === 'monitor' ? '实时监控' : q.fundingSource ? '公开 REST' : '—'}</td>
                  <td className="mono">{fmtDateTime(q.fundingAt)}</td>
                  <td className="mono">
                    {q.exchange === 'gate' && q.oiContracts != null
                      ? q.contractSize == null ? '缺合约乘数' : `${fmtCompactCoins(q.oiCoin)}（${q.oiContracts} 张 × ${q.contractSize}）`
                      : fmtCompactCoins(q.oiCoin)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function DexPressureCard({ detail }: { detail: TokenRegimeDetailView }) {
  return (
    <div className="panel token-regime-panel">
      <div className="section-head">
        <h3>c) DEX 抛压与池深度（DexScreener）</h3>
        <span className="token-regime-meta">
          {detail.dex ? `采样于 ${fmtDateTime(detail.dex.sampledAt)}` : '暂无 DEX 池快照'}
        </span>
      </div>
      {detail.dex ? (
        <>
          <dl className="token-regime-kv-grid">
            <div>
              <dt>主力池总深度</dt>
              <dd className="mono">{fmtCompactUsd(detail.dex.liquidityUsd)}</dd>
            </div>
            <div>
              <dt>1h 卖笔占比</dt>
              <dd className={`mono ${(detail.dex.sellShareH1 ?? 0) >= 0.6 ? 'token-regime-neg' : ''}`}>
                {detail.dex.sellShareH1 !== null ? `${(detail.dex.sellShareH1 * 100).toFixed(1)}%` : '—'}
              </dd>
            </div>
            <div>
              <dt>1h 买 / 卖笔数</dt>
              <dd className="mono">{detail.dex.buysH1} 买 / {detail.dex.sellsH1} 卖</dd>
            </div>
            <div>
              <dt>5m / 1h / 24h 成交量</dt>
              <dd className="mono">
                {fmtCompactUsd(detail.dex.volumeM5)} / {fmtCompactUsd(detail.dex.volumeH1)} / {fmtCompactUsd(detail.dex.volumeH24)}
              </dd>
            </div>
          </dl>
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>池子</th>
                  <th>链</th>
                  <th>深度</th>
                  <th>1h 买卖笔</th>
                </tr>
              </thead>
              <tbody>
                {detail.dex.pools.map(p => (
                  <tr key={`${p.chainId}:${p.pairAddress}`}>
                    <td><strong>{p.dexId}</strong> / {p.quoteSymbol} · {shortHex(p.pairAddress)}</td>
                    <td>{chainShortName(p.chainId)}</td>
                    <td className="mono">{fmtCompactUsd(p.liquidityUsd)}</td>
                    <td className="mono">{p.buysH1} / {p.sellsH1}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <p className="token-regime-meta">尚未绑定主网/BSC/Base 合约或 DexScreener 暂无深度 ≥ $1,000 的主池。</p>
      )}
    </div>
  );
}
