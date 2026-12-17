// 区域三卡片 b)：链上大户持仓、CEX 充提流水、内部归集剔除与手动地址标注表单。
import { Tag } from 'lucide-react';
import type { FormEvent } from 'react';
import {
  ADDRESS_TAG_TYPES,
  shortHex,
  TOKEN_REGIME_SUPPORTED_CHAINS,
  type AddressTagType,
  type TokenRegimeChainId,
} from '../../../src/token-regime/contracts.ts';
import type { TokenRegimeDetailView } from '../../../src/token-regime/types.ts';
import { TableEmpty } from '../StateViews.tsx';
import {
  ADDRESS_TAG_LABELS,
  chainShortName,
  fmtCompactCoins,
  fmtCompactUsd,
  fmtDateTime,
  transferFlowBadge,
  type AddressTagDraft,
} from '../token-regime-form.ts';
import type { NoticeState } from './shared.ts';

interface Props {
  detail: TokenRegimeDetailView;
  detailStale: boolean;
  storageAvailable: boolean;
  tagDraft: AddressTagDraft;
  onChangeTagDraft: (next: AddressTagDraft) => void;
  tagSaving: boolean;
  deletingTagKey: string | null;
  tagNotice: NoticeState;
  onSaveTag: (event: FormEvent) => void;
  onDeleteTag: (chainId: TokenRegimeChainId, address: string, tokenId: string | null) => void;
}

export function TokenRegimeOnchainCard({
  detail,
  detailStale,
  storageAvailable,
  tagDraft,
  onChangeTagDraft,
  tagSaving,
  deletingTagKey,
  tagNotice,
  onSaveTag,
  onDeleteTag,
}: Props) {
  return (
    <div className="panel token-regime-panel">
      <div className="section-head">
        <h3>b) 链上大户与 CEX 充提（ETH / BSC / Base）</h3>
        <span className="token-regime-meta">
          {detailStale ? '上次快照 · ' : ''}1h 净充所 {fmtCompactUsd(detail.onchain.cexNetInflow1hUsd, true)} · 24h 净充所 {fmtCompactUsd(detail.onchain.cexNetInflow24hUsd, true)}
          {detail.onchain.internalRebalanceCount24h !== null ? ` · 已剔除内部归集 ${detail.onchain.internalRebalanceCount24h} 笔` : ''}
        </span>
      </div>
      <p className="token-regime-sub">
        {detailStale ? '当前资金流窗口覆盖待核实' : detail.token.flowCoverage.detail}
        {detail.token.flowCoverage.through !== null ? ` · 共同区块时间截至 ${fmtDateTime(detail.token.flowCoverage.through)}` : ''}
        {detail.token.chains.length > 0 ? ' · 按采集时价格估算 USD，缺价或覆盖不足的窗口留空' : ''}
      </p>
      {detail.onchain.cursors.map(c => (
        <p className="token-regime-meta" key={`${c.chainId}:${c.tokenAddress}`}>
          {chainShortName(c.chainId)} · {shortHex(c.tokenAddress)} · {c.endpointLabel || 'RPC'}
          {c.lastBlock !== null ? ` · #${c.lastBlock} · ${fmtDateTime(c.coveredTo)}` : ' · 未采集'}
          {c.truncated ? ' · 补扫中' : ''}{c.lastError ? ` · ${c.lastError}` : ''}
        </p>
      ))}

      {detail.onchain.holders.length === 0 ? (
        <p className="token-regime-meta">未绑定链合约或尚未完成首轮持仓扫描。</p>
      ) : (
        detail.onchain.holders.map(snap => (
          <div key={snap.chainId} className="token-regime-subblock">
            <div className="token-regime-subblock-head">
              <strong>{chainShortName(snap.chainId)} Top 持仓</strong>
              <span className="token-regime-meta">持仓快照 {fmtDateTime(snap.capturedAt)}</span>
              <span className={`token-regime-badge ${snap.sourceMode === 'blockscout_v2' ? 'ok' : 'warning'}`}>
                {snap.sourceMode === 'blockscout_v2'
                  ? '全网 Top 持仓（Blockscout v2）'
                  : '已知/活跃地址快照（RPC Multicall3 降级，非全网完整榜）'}
              </span>
            </div>
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>地址 / 标签</th>
                    <th>持仓量</th>
                    <th>占比</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {snap.holders.slice(0, 8).map(h => (
                    <tr key={h.address}>
                      <td>
                        <span className="mono">{h.shortAddress}</span>
                        {h.label ? (
                          <span className="token-regime-badge info">{h.label}</span>
                        ) : null}
                      </td>
                      <td className="mono">{fmtCompactCoins(h.balanceTokens)}</td>
                      <td className="mono">{h.sharePct !== null ? `${h.sharePct.toFixed(2)}%` : '—'}</td>
                      <td>
                        <button
                          type="button"
                          className="button ghost"
                          onClick={() => onChangeTagDraft({
                            chainId: String(snap.chainId),
                            address: h.address,
                            scope: 'token',
                            tagType: h.tagType ?? 'market_maker',
                            label: h.label ?? '',
                            exchangeName: h.exchangeName ?? '',
                          })}
                        >
                          <Tag size={12} aria-hidden="true" />
                          <span>打标签</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))
      )}

      <div className="token-regime-subblock">
        <strong>所选时段最近 12 笔大额或关键地址转账</strong>
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>时间</th>
                <th>归因</th>
                <th>流向</th>
                <th>金额</th>
              </tr>
            </thead>
            <tbody>
              {detail.onchain.transfers.length === 0 ? (
                <tr><td colSpan={4}><TableEmpty>近期暂无大额转所或关键地址转账</TableEmpty></td></tr>
              ) : (
                detail.onchain.transfers.slice(0, 12).map(tx => {
                  const badge = transferFlowBadge(tx);
                  return (
                    <tr key={`${tx.chainId}:${tx.txHash}:${tx.logIndex}`}>
                      <td className="mono">{fmtDateTime(tx.timestamp)}</td>
                      <td><span className={`token-regime-badge ${badge.tone}`}>{badge.text}</span></td>
                      <td className="token-regime-wrap-cell">
                        {tx.fromLabel ?? shortHex(tx.fromAddress)} → {tx.toLabel ?? shortHex(tx.toAddress)}
                      </td>
                      <td className="mono">{fmtCompactUsd(tx.usdValue)}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 地址手动打标签表单 */}
      <form className="token-regime-mini-form" onSubmit={onSaveTag}>
        <strong>手动标注地址标签（写后即时重算 CEX 净流入）</strong>
        {tagNotice ? <p className={`panel-note ${tagNotice.tone === 'error' ? 'err' : ''}`} role="status">{tagNotice.text}</p> : null}
        <div className="token-regime-form-grid">
          <label className="token-regime-field">
            <span>链</span>
            <select value={tagDraft.chainId} onChange={e => onChangeTagDraft({ ...tagDraft, chainId: e.target.value })}>
              {TOKEN_REGIME_SUPPORTED_CHAINS.map(cid => (
                <option key={cid} value={String(cid)}>{chainShortName(cid)}</option>
              ))}
            </select>
          </label>
          <label className="token-regime-field">
            <span>地址 (0x...)</span>
            <input
              type="text"
              required
              value={tagDraft.address}
              placeholder="0x..."
              onChange={e => onChangeTagDraft({ ...tagDraft, address: e.target.value })}
            />
          </label>
          <label className="token-regime-field">
            <span>标签类型</span>
            <select value={tagDraft.tagType} onChange={e => onChangeTagDraft({ ...tagDraft, tagType: e.target.value as AddressTagType })}>
              {ADDRESS_TAG_TYPES.map(t => (
                <option key={t} value={t}>{ADDRESS_TAG_LABELS[t]}</option>
              ))}
            </select>
          </label>
          <label className="token-regime-field">
            <span>备注名称</span>
            <input
              type="text"
              required
              value={tagDraft.label}
              placeholder="做市商 A"
              onChange={e => onChangeTagDraft({ ...tagDraft, label: e.target.value })}
            />
          </label>
          <label className="token-regime-field">
            <span>生效范围</span>
            <select value={tagDraft.scope} onChange={e => onChangeTagDraft({ ...tagDraft, scope: e.target.value as 'token' | 'global' })}>
              <option value="token">仅当前币种</option>
              <option value="global">全局跨币生效</option>
            </select>
          </label>
          <label className="token-regime-field">
            <span>交易所名（CEX 标签选填）</span>
            <input
              type="text"
              value={tagDraft.exchangeName}
              placeholder="Binance / OKX"
              onChange={e => onChangeTagDraft({ ...tagDraft, exchangeName: e.target.value })}
            />
          </label>
        </div>
        <div className="token-regime-form-actions">
          <button type="submit" className="button primary" disabled={tagSaving || !storageAvailable}>
            {tagSaving ? '保存中…' : '保存地址标签'}
          </button>
        </div>
      </form>

      {detail.onchain.tags.filter(t => t.source === 'manual').length > 0 ? (
        <div className="token-regime-chip-row">
          {detail.onchain.tags.filter(t => t.source === 'manual').map(t => (
            <span key={`${t.chainId}:${t.address}:${t.tokenId ?? ''}`} className="token-regime-pill muted">
              {chainShortName(t.chainId)} · {t.label} ({shortHex(t.address)})
              <button
                type="button"
                className="token-regime-x-btn"
                aria-label={`删除标签 ${t.label}`}
                disabled={deletingTagKey !== null || !storageAvailable}
                onClick={() => onDeleteTag(t.chainId, t.address, t.tokenId)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
