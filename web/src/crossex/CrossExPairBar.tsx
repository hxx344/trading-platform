import { useEffect, useState } from 'react';
import { ArrowLeftRight, Plus, RefreshCw } from 'lucide-react';
import { PAIR_PRESETS, PAIR_RATIO_MAX, pairKey, samePair, VENUE_SHORT_NAME } from '../../../src/crossex/pair.ts';
import { ALL_VENUES, type CatalogItem, type CatalogResponse, type LegSide, type PairConfig, type Venue } from '../../../src/crossex/types.ts';
import { api } from '../api.ts';

interface LegDraft {
  venue: Venue;
  symbol: string;
  side: LegSide;
  query: string;
}

function useCatalogSearch(open: boolean, venue: Venue, query: string, refreshNonce: number) {
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      setError(null);
      try {
        const qs = new URLSearchParams({ venue, limit: '80' });
        if (query.trim()) qs.set('q', query.trim());
        if (refreshNonce > 0) qs.set('refresh', '1');
        const res = await api<CatalogResponse>('/api/crossex/catalog?' + qs.toString(), { signal: ctrl.signal, timeoutMs: 20_000 });
        setItems(res.items ?? []);
        setStale(Boolean(res.stale));
      } catch (err) {
        if (!ctrl.signal.aborted) {
          setError(err instanceof Error ? err.message : '读取合约目录失败');
        }
      } finally {
        if (!ctrl.signal.aborted) setLoading(false);
      }
    }, 180);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [open, venue, query, refreshNonce]);
  return { items, loading, error, stale };
}

function LegPicker({
  title,
  value,
  onChange,
  open,
  refreshNonce,
}: {
  title: string;
  value: LegDraft;
  onChange: (next: LegDraft) => void;
  open: boolean;
  refreshNonce: number;
}) {
  const { items, loading, error, stale } = useCatalogSearch(open, value.venue, value.query, refreshNonce);
  const selectedItem = items.find(it => it.symbol === value.symbol);
  const hasCurrent = Boolean(selectedItem);
  return <div className="cx-custom-leg">
    <div className="cx-line">
      <b>{title}</b>
      <small className="muted">
        {loading ? '搜索中…' : stale ? '使用缓存目录' : `${items.length} 个可选永续合约`}
      </small>
    </div>
    <div className="cx-custom-leg-row">
      <select aria-label={`${title} 交易所`} value={value.venue} onChange={e => onChange({ ...value, venue: e.target.value as Venue, symbol: '', query: '' })}>
        {ALL_VENUES.map(v => <option key={v} value={v}>{VENUE_SHORT_NAME[v]} ({v})</option>)}
      </select>
      <input
        aria-label={`${title} 搜索合约`}
        placeholder="搜索币种如 EWY / KORU / BTC"
        maxLength={32}
        value={value.query}
        onChange={e => onChange({ ...value, query: e.target.value })}
      />
      <div className="cx-seg" role="group" aria-label={`${title} 方向`}>
        <button type="button" aria-pressed={value.side === 'LONG'} onClick={() => onChange({ ...value, side: 'LONG' })}>多</button>
        <button type="button" aria-pressed={value.side === 'SHORT'} onClick={() => onChange({ ...value, side: 'SHORT' })}>空</button>
      </div>
    </div>
    <select aria-label={`${title} 合约`} value={value.symbol} onChange={e => onChange({ ...value, symbol: e.target.value })}>
      {!hasCurrent && value.symbol && <option value={value.symbol}>{value.symbol}</option>}
      {!value.symbol && <option value="">请选择合约…</option>}
      {items.map(it => (
        <option key={it.symbol} value={it.symbol}>
          {it.base}/{it.quote} · {it.symbol} · {it.defaultLeverage}×{it.supportCross ? ' · 全仓' : ' · 仅逐仓'}{it.supportRpi ? ' · RPI' : ''}
        </option>
      ))}
    </select>
    {selectedItem && !selectedItem.supportCross && (
      <small className="cx-warn">仅逐仓，不与全仓互抵保证金</small>
    )}
    {error && <small className="cx-warn">{error}</small>}
  </div>;
}

export function CrossExPairBar({
  pair,
  disabled,
  onSelect,
}: {
  pair: PairConfig;
  disabled: boolean;
  onSelect: (next: PairConfig) => void;
}) {
  const [open, setOpen] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [legA, setLegA] = useState<LegDraft>({ venue: pair.legA.venue, symbol: pair.legA.symbol, side: pair.legA.side, query: '' });
  const [legB, setLegB] = useState<LegDraft>({ venue: pair.legB.venue, symbol: pair.legB.symbol, side: pair.legB.side, query: '' });
  const [ratioMode, setRatioMode] = useState<'qty' | 'notional'>(pair.ratioMode);
  const [ratio, setRatio] = useState(pair.ratio);
  const [customErr, setCustomErr] = useState<string | null>(null);

  const isPreset = PAIR_PRESETS.some(p => samePair(p, pair));

  function openCustom() {
    setLegA({ venue: pair.legA.venue, symbol: pair.legA.symbol, side: pair.legA.side, query: '' });
    setLegB({ venue: pair.legB.venue, symbol: pair.legB.symbol, side: pair.legB.side, query: '' });
    setRatioMode(pair.ratioMode);
    setRatio(pair.ratio);
    setCustomErr(null);
    setOpen(prev => !prev);
  }

  function applyCustom() {
    const cleanRatio = ratio.trim();
    if (!legA.symbol || !legB.symbol) {
      setCustomErr('请先为两条腿各选一个合约');
      return;
    }
    if (legA.symbol === legB.symbol) {
      setCustomErr('两条腿不能选择完全相同的合约');
      return;
    }
    if (!/^\d{1,6}(?:\.\d{1,6})?$/.test(cleanRatio) || Number(cleanRatio) <= 0 || Number(cleanRatio) > PAIR_RATIO_MAX) {
      setCustomErr(`配比须为 0 至 ${PAIR_RATIO_MAX} 之间的正数`);
      return;
    }
    const next: PairConfig = {
      id: `custom-${legA.symbol}-${legA.side}-${legB.symbol}-${legB.side}-${ratioMode}-${cleanRatio}`,
      legA: { venue: legA.venue, symbol: legA.symbol, side: legA.side },
      legB: { venue: legB.venue, symbol: legB.symbol, side: legB.side },
      ratioMode,
      ratio: cleanRatio,
    };
    const matched = PAIR_PRESETS.find(p => samePair(p, next));
    setCustomErr(null);
    setOpen(false);
    onSelect(matched ?? next);
  }

  return <section className="cx-pairbar" aria-label="双腿组合切换">
    <div className="cx-preset-row">
      {PAIR_PRESETS.map(p => (
        <button
          key={p.id}
          type="button"
          className="cx-preset-pill"
          disabled={disabled}
          aria-pressed={samePair(p, pair)}
          onClick={() => { setOpen(false); onSelect(p); }}
        >
          {p.label}
        </button>
      ))}
      <button
        type="button"
        className="cx-preset-pill"
        disabled={disabled}
        aria-pressed={open || !isPreset}
        onClick={openCustom}
      >
        <Plus size={12} aria-hidden="true" /> 自定义
      </button>
    </div>
    {open && <div className="cx-custom-panel" data-pair-key={pairKey(pair)}>
      <div className="cx-custom-legs">
        <LegPicker title="主腿 A（先发/挂单腿）" value={legA} onChange={setLegA} open={open} refreshNonce={refreshNonce} />
        <button
          type="button"
          className="button secondary"
          aria-label="互换两条腿"
          onClick={() => { setLegA(legB); setLegB(legA); }}
        >
          <ArrowLeftRight size={14} aria-hidden="true" />
        </button>
        <LegPicker title="对冲腿 B（自动配平腿）" value={legB} onChange={setLegB} open={open} refreshNonce={refreshNonce} />
      </div>
      <div className="cx-custom-ratio">
        <div className="cx-seg" role="group" aria-label="配比方式">
          <button type="button" aria-pressed={ratioMode === 'notional'} onClick={() => setRatioMode('notional')}>按名义比例（如 1:3）</button>
          <button type="button" aria-pressed={ratioMode === 'qty'} onClick={() => setRatioMode('qty')}>按等股比例（如 1:1）</button>
        </div>
        <label>
          腿B / 腿A 倍数
          <input maxLength={12} inputMode="decimal" value={ratio} onChange={e => setRatio(e.target.value)} />
        </label>
        <button type="button" className="button secondary" onClick={() => setRefreshNonce(n => n + 1)}>
          <RefreshCw size={13} aria-hidden="true" />刷新目录
        </button>
        <button type="button" className="button secondary" onClick={() => setOpen(false)}>取消</button>
        <button type="button" className="button primary" onClick={applyCustom}>应用组合</button>
      </div>
      {customErr && <small className="cx-warn" role="alert">{customErr}</small>}
      <small className="muted">目录来自 Gate CrossEx 永续清单（9 家永续所，自动过滤已下线合约；全仓优先排序，逐仓合约会明确标注「仅逐仓」）。</small>
    </div>}
  </section>;
}
