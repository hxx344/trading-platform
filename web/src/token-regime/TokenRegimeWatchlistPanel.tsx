// 区域二：深度观察池总览、人工核验合约添加表单与单币四维采样控制。
import { Plus, Search, Trash2 } from 'lucide-react';
import type { FormEvent } from 'react';
import { shortHex, TOKEN_REGIME_SUPPORTED_CHAINS } from '../../../src/token-regime/contracts.ts';
import type { SearchCandidateResult, TokenRegimeStateView } from '../../../src/token-regime/types.ts';
import { Callout, TableEmpty } from '../StateViews.tsx';
import {
  chainShortName,
  fmtCompactUsd,
  fmtFunding8h,
  fmtSignedPct,
  REGIME_PHASE_META,
  type WatchlistDraft,
} from './token-regime-form.ts';
import { signTone, type NoticeState } from './shared.ts';

interface Props {
  data: TokenRegimeStateView;
  activeTokenId: string | null;
  stateStale: boolean;
  savingSampling: boolean;
  searchDisabled: boolean;
  addFormOpen: boolean;
  onToggleAddForm: () => void;
  onCloseAddForm: () => void;
  watchDraft: WatchlistDraft;
  onChangeWatchDraft: (next: WatchlistDraft | ((prev: WatchlistDraft) => WatchlistDraft)) => void;
  alphaVerifiedBanner?: { tone: 'success' | 'info'; text: string } | null;
  searching: boolean;
  searchResult: SearchCandidateResult | null;
  watchSaving: boolean;
  deletingWatchId: string | null;
  watchNotice: NoticeState;
  onSearchCandidates: (qInput?: string) => void;
  onSaveWatchlist: (event: FormEvent) => void;
  onSelectToken: (id: string) => void;
  onToggleTokenSampling: (enabled: boolean, tokenId: string) => void;
  onDeleteWatched: (id: string) => void;
}

export function TokenRegimeWatchlistPanel({
  data,
  activeTokenId,
  stateStale,
  savingSampling,
  searchDisabled,
  addFormOpen,
  onToggleAddForm,
  onCloseAddForm,
  watchDraft,
  onChangeWatchDraft,
  alphaVerifiedBanner = null,
  searching,
  searchResult,
  watchSaving,
  deletingWatchId,
  watchNotice,
  onSearchCandidates,
  onSaveWatchlist,
  onSelectToken,
  onToggleTokenSampling,
  onDeleteWatched,
}: Props) {
  return (
    <section className="panel token-regime-panel" aria-label="深度观察池总览">
      <div className="section-head">
        <div>
          <h2>区域二 · 深度观察池总览</h2>
          <p className="token-regime-meta">上限 20 个币种 · 切换单币采样会中断正在进行的整轮采样，未完成的任务将在下一轮按新设置重试。</p>
        </div>
        <button
          type="button"
          className="button primary"
          aria-expanded={addFormOpen}
          onClick={onToggleAddForm}
        >
          <Plus size={14} aria-hidden="true" />
          <span>{addFormOpen ? '收起添加表单' : '添加观察币'}</span>
        </button>
      </div>

      {watchNotice ? (
        <p className={`panel-note ${watchNotice.tone === 'error' ? 'err' : ''}`} role="status">{watchNotice.text}</p>
      ) : null}

      {addFormOpen ? (
        <form className="token-regime-form-box" onSubmit={onSaveWatchlist}>
          <div className="token-regime-form-head">
            <strong>新增 / 更新深度观察币（严禁同名盲绑，合约须人工核验确认）</strong>
            <button
              type="button"
              className="button secondary"
              disabled={searchDisabled || searching || !watchDraft.symbol.trim()}
              onClick={() => onSearchCandidates()}
            >
              <Search size={14} aria-hidden="true" />
              <span>{searching ? '检索中…' : '检索 DexScreener 候选合约 & DefiLlama'}</span>
            </button>
          </div>

          {alphaVerifiedBanner ? (
            <Callout tone={alphaVerifiedBanner.tone} className="token-regime-alpha-verified-callout">
              {alphaVerifiedBanner.text}
            </Callout>
          ) : null}

          <div className="token-regime-form-grid">
            <label className="token-regime-field">
              <span>币种符号（如 ONDO / CAP）</span>
              <input
                type="text"
                required
                disabled={Boolean(watchDraft.id)}
                value={watchDraft.symbol}
                placeholder="ONDO"
                onChange={e => onChangeWatchDraft({ ...watchDraft, symbol: e.target.value })}
              />
            </label>
            <label className="token-regime-field">
              <span>展示名称（选填）</span>
              <input
                type="text"
                value={watchDraft.displayName}
                placeholder="Ondo Finance"
                onChange={e => onChangeWatchDraft({ ...watchDraft, displayName: e.target.value })}
              />
            </label>
            <label className="token-regime-field">
              <span>绑定 EVM 链（留空合约地址则仅衍生品模式入池）</span>
              <select value={watchDraft.chainId} onChange={e => onChangeWatchDraft({ ...watchDraft, chainId: e.target.value })}>
                {TOKEN_REGIME_SUPPORTED_CHAINS.map(cid => (
                  <option key={cid} value={String(cid)}>{chainShortName(cid)} ({cid})</option>
                ))}
              </select>
            </label>
            <label className="token-regime-field">
              <span>ERC-20 合约地址（选填，须人工核对）</span>
              <input
                type="text"
                value={watchDraft.tokenAddress}
                placeholder="0x..."
                onChange={e => onChangeWatchDraft({ ...watchDraft, tokenAddress: e.target.value })}
              />
            </label>
            <label className="token-regime-field">
              <span>小数位（默认 18）</span>
              <input
                type="text"
                inputMode="numeric"
                value={watchDraft.decimals}
                placeholder="18"
                onChange={e => onChangeWatchDraft({ ...watchDraft, decimals: e.target.value })}
              />
            </label>
            <label className="token-regime-field">
              <span>DefiLlama Protocol Slug（选填）</span>
              <input
                type="text"
                value={watchDraft.llamaSlug}
                placeholder="ondo-finance"
                onChange={e => onChangeWatchDraft({ ...watchDraft, llamaSlug: e.target.value })}
              />
            </label>
            <label className="token-regime-field">
              <span>总供应量（选填，缺 FDV 时交叉估算）</span>
              <input
                type="text"
                inputMode="decimal"
                value={watchDraft.totalSupply}
                placeholder="10000000000"
                onChange={e => onChangeWatchDraft({ ...watchDraft, totalSupply: e.target.value })}
              />
            </label>
            <label className="token-regime-field">
              <span>备注（选填）</span>
              <input
                type="text"
                value={watchDraft.notes}
                placeholder="关注解锁与做市商充所"
                onChange={e => onChangeWatchDraft({ ...watchDraft, notes: e.target.value })}
              />
            </label>
          </div>

          {searchResult && (searchResult.contracts.length > 0 || searchResult.protocols.length > 0) ? (
            <div className="token-regime-candidates">
              {searchResult.contracts.length > 0 ? (
                <div className="token-regime-candidate-block">
                  <span className="token-regime-meta">DexScreener 候选合约（点击核验填入，绝不自动绑定）：</span>
                  <div className="token-regime-chip-row">
                    {searchResult.contracts.map(c => (
                      <button
                        key={`${c.chainId}:${c.tokenAddress}`}
                        type="button"
                        className="button ghost"
                        onClick={() => onChangeWatchDraft(prev => ({
                          ...prev,
                          chainId: String(c.chainId),
                          tokenAddress: c.tokenAddress,
                          displayName: (prev.displayName || c.name).slice(0, 48),
                        }))}
                      >
                        {c.chainName} · {c.symbol} · {shortHex(c.tokenAddress)} · 池深 {fmtCompactUsd(c.liquidityUsd)}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              {searchResult.protocols.length > 0 ? (
                <div className="token-regime-candidate-block">
                  <span className="token-regime-meta">DefiLlama 协议候选：</span>
                  <div className="token-regime-chip-row">
                    {searchResult.protocols.map(p => (
                      <button
                        key={p.slug}
                        type="button"
                        className="button ghost"
                        onClick={() => onChangeWatchDraft(prev => ({ ...prev, llamaSlug: p.slug }))}
                      >
                        {p.name} ({p.slug}) · TVL {fmtCompactUsd(p.tvlUsd)}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="token-regime-form-actions">
            <button type="submit" className="button primary" disabled={watchSaving || !data.storageAvailable}>
              {watchSaving ? '保存中…' : '确认加入观察池'}
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={onCloseAddForm}
            >
              取消
            </button>
          </div>
        </form>
      ) : null}

      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>币种</th>
              <th>{stateStale ? '快照阶段' : '当前阶段'}</th>
              <th>核心人话证据</th>
              <th>24h 涨跌</th>
              <th>8h 费率</th>
              <th>按币 OI 24h (同集合)</th>
              <th>24h CEX 净流入</th>
              <th>DEX 卖笔占比</th>
              <th>TVL / FDV</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {data.watchlist.length === 0 ? (
              <tr><td colSpan={10}><TableEmpty>观察池为空，可从上方初筛雷达一键加入或点击右上角「添加观察币」</TableEmpty></td></tr>
            ) : (
              data.watchlist.map(item => {
                const meta = REGIME_PHASE_META[item.regime];
                const selected = item.id === activeTokenId;
                return (
                  <tr key={item.id} className={selected ? 'token-regime-row-active' : undefined}>
                    <td>
                      <button type="button" className="token-regime-link-btn" onClick={() => onSelectToken(item.id)}>
                        <strong>{item.symbol}</strong>
                      </button>
                      {!stateStale && !item.enabled ? <small className="token-regime-cell-sub">单币采样已暂停</small> : null}
                      <div className="token-regime-tag-list">
                        {item.chains.length === 0
                          ? <span className="token-regime-meta">仅衍生品</span>
                          : item.chains.map(c => (
                            <span key={`${c.chainId}:${c.tokenAddress}`} className="token-regime-chain-tag">
                              {chainShortName(c.chainId)}
                            </span>
                          ))}
                      </div>
                    </td>
                    <td>
                      <span className={`token-regime-badge ${meta.tone}`}>{meta.label}</span>
                      {item.pendingCount > 0 && item.candidateRegime !== item.regime ? (
                        <small className="token-regime-cell-sub">
                          待确认→{REGIME_PHASE_META[item.candidateRegime].shortLabel} ({item.pendingCount}/2)
                        </small>
                      ) : null}
                    </td>
                    <td className="token-regime-evidence-cell">
                      <div>{item.primaryEvidence}</div>
                      {(() => {
                        const conflict = item.evidences.find(e => e.stance === 'conflicting');
                        return conflict ? <small className="token-regime-conflict-note">{conflict.summary}</small> : null;
                      })()}
                    </td>
                    <td className={`mono ${signTone(item.change24hPct)}`}>{fmtSignedPct(item.change24hPct, 1)}</td>
                    <td className={`mono ${signTone(item.fundingRate8h)}`}>{fmtFunding8h(item.fundingRate8h)}</td>
                    <td className={`mono ${signTone(item.oiChange24hPct)}`}>
                      {fmtSignedPct(item.oiChange24hPct, 1)}
                      <small className="token-regime-cell-sub">
                        {item.oiSharedVenues.length > 0 ? item.oiSharedVenues.join('+') : '—'}
                      </small>
                    </td>
                    <td className={`mono ${item.cexNetInflow24hUsd === null ? '' : item.cexNetInflow24hUsd > 0 ? 'token-regime-neg' : 'token-regime-pos'}`}>
                      {stateStale && item.chains.length > 0
                        ? '覆盖待核实'
                        : item.chains.length && !item.flowCoverage.complete24h
                        ? <span title={item.flowCoverage.detail}>覆盖不足</span>
                        : fmtCompactUsd(item.cexNetInflow24hUsd, true)}
                    </td>
                    <td className="mono">
                      {item.dexSellShareH1 !== null ? `${(item.dexSellShareH1 * 100).toFixed(1)}%` : '—'}
                    </td>
                    <td className="mono">
                      {item.tvlFdvRatio !== null
                        ? `${(item.tvlFdvRatio * 100).toFixed(1)}%`
                        : item.llamaSlug ? '—' : '不适用 TVL'}
                    </td>
                    <td>
                      <div className="token-regime-btn-group">
                        <button type="button" className="button secondary" onClick={() => onSelectToken(item.id)}>
                          复盘详情
                        </button>
                        <button
                          type="button"
                          className="button ghost"
                          title="调整该币四维采样与自动告警。切换会中断本轮采样，下一轮雷达和其他已启用币种照常采集。"
                          aria-label={stateStale ? `${item.symbol} 采样状态未知` : `${item.enabled ? '暂停' : '恢复'} ${item.symbol} 采样`}
                          disabled={stateStale || !data.samplingEnabled || !data.storageAvailable || savingSampling}
                          onClick={() => onToggleTokenSampling(!item.enabled, item.id)}
                        >
                          {stateStale ? '采样状态未知' : item.enabled ? '暂停采样' : '恢复采样'}
                        </button>
                        <button
                          type="button"
                          className="button danger"
                          aria-label={`移出 ${item.symbol}`}
                          disabled={deletingWatchId !== null || !data.storageAvailable}
                          onClick={() => onDeleteWatched(item.id)}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
