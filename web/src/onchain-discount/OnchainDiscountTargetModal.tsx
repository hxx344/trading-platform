// 添加自定义链上折价与超发监控标的表单面板（支持 EVM 与 Solana）。
import { useRef, useState, type FormEvent } from 'react';
import {
  ASSET_CATEGORY_LABELS,
  CHAIN_CONFIGS,
  CUSTOM_TARGET_CATEGORIES,
  SUPPORTED_CHAINS,
} from '../../../src/onchain-discount/contracts.ts';
import type {
  OnchainAssetCategory,
  OnchainDiscountStateView,
} from '../../../src/onchain-discount/types.ts';
import { api } from '../api.ts';
import { Callout } from '../StateViews.tsx';
import {
  buildCustomTargetPayload,
  initialCustomTargetForm,
  type CustomTargetFormState,
} from './onchain-discount-form.ts';

export function OnchainDiscountTargetModal({
  onSaved,
  onClose,
}: {
  onSaved: (next: OnchainDiscountStateView) => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState<CustomTargetFormState>(initialCustomTargetForm);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  function update(patch: Partial<CustomTargetFormState>) {
    setError(null);
    setForm(prev => {
      const next = { ...prev, ...patch };
      if (patch.chainId !== undefined && patch.decimals === undefined) {
        if (patch.chainId === 'solana' && prev.decimals === '18') next.decimals = '9';
        else if (patch.chainId !== 'solana' && prev.decimals === '9' && !prev.tokenAddress) next.decimals = '18';
      }
      return next;
    });
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (busyRef.current) return;
    const built = buildCustomTargetPayload(form);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    busyRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const next = await api<OnchainDiscountStateView>('/api/onchain-discount/targets/save', {
        body: built.payload,
      });
      onSaved(next);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '添加失败');
    } finally {
      busyRef.current = false;
      setSubmitting(false);
    }
  }

  return <section className="panel" aria-label="添加自定义监控标的">
    <div className="section-head">
      <div>
        <h2>添加自定义监控标的</h2>
        <p>录入突发事件中的包装币、跨链币或 LST 合约（支持 Ethereum / Arbitrum / Base / BSC / Avalanche / Solana）。</p>
      </div>
      <button type="button" className="button secondary" onClick={onClose}>取消</button>
    </div>

    <form className="panel-body" onSubmit={handleSubmit}>
      <div className="od-form-grid">
        <label className="od-filter-field">
          <span>区块链网络</span>
          <select data-slot="select-trigger" value={form.chainId} onChange={e => update({ chainId: e.target.value })}>
            {SUPPORTED_CHAINS.map(cid => (
              <option key={String(cid)} value={String(cid)}>{CHAIN_CONFIGS[cid].name}</option>
            ))}
          </select>
        </label>
        <label className="od-filter-field">
          <span>锚定现货币种（如 TAO）</span>
          <input data-slot="input" type="text" value={form.anchorSymbol} placeholder="TAO"
            onChange={e => update({ anchorSymbol: e.target.value })} autoComplete="off" spellCheck={false} />
        </label>
        <label className="od-filter-field">
          <span>链上代币代码（如 wTAO）</span>
          <input data-slot="input" type="text" value={form.tokenSymbol} placeholder="wTAO"
            onChange={e => update({ tokenSymbol: e.target.value })} autoComplete="off" spellCheck={false} />
        </label>
        <label className="od-filter-field">
          <span>资产类别</span>
          <select data-slot="select-trigger" value={form.category}
            onChange={e => update({ category: e.target.value as OnchainAssetCategory })}>
            {CUSTOM_TARGET_CATEGORIES.map(cat => (
              <option key={cat} value={cat}>{ASSET_CATEGORY_LABELS[cat]}</option>
            ))}
          </select>
        </label>
        <label className="od-filter-field od-search">
          <span>合约 / Mint 地址</span>
          <input data-slot="input" type="text" value={form.tokenAddress}
            placeholder={form.chainId === 'solana' ? 'Solana Mint 地址' : '0x...'}
            onChange={e => update({ tokenAddress: e.target.value })} autoComplete="off" spellCheck={false} />
        </label>
        <label className="od-filter-field">
          <span>精度 (decimals)</span>
          <input data-slot="input" type="text" inputMode="numeric" value={form.decimals}
            onChange={e => update({ decimals: e.target.value })} />
        </label>
        <label className="od-filter-field">
          <span>跨链桥 / 协议（选填）</span>
          <input data-slot="input" type="text" value={form.protocol} placeholder="Tao Bridge / Wormhole"
            onChange={e => update({ protocol: e.target.value })} />
        </label>
        <label className="od-filter-field">
          <span>备注（选填）</span>
          <input data-slot="input" type="text" value={form.notes} placeholder="事件背景说明"
            onChange={e => update({ notes: e.target.value })} />
        </label>
      </div>

      <div className="od-verdict-checks">
        <label className="od-check-inline">
          <input type="checkbox" checked={form.fixedCap} onChange={e => update({ fixedCap: e.target.checked })} />
          <span>固定上限代币（1h 增发 &ge;1.5% 即触发超发预警）</span>
        </label>
        {form.chainId !== 'solana' ? (
          <label className="od-check-inline">
            <input type="checkbox" checked={form.checkPaused} onChange={e => update({ checkPaused: e.target.checked })} />
            <span>同步探测合约 paused() 状态</span>
          </label>
        ) : null}
      </div>

      {error ? <Callout tone="error">{error}</Callout> : null}

      <div className="toolbar">
        <button type="submit" className="button primary" disabled={submitting}>
          {submitting ? '保存中…' : '加入监控'}
        </button>
      </div>
    </form>
  </section>;
}
