import { useEffect, useRef, useState } from 'react';
import { pepeUnits } from '../../../src/crossex/pepe.ts';
import { ArrowLeftRight, RefreshCw } from 'lucide-react';
import {
  MARKET_SUPPORTED_VENUES, parseSymbolInfo, PAIR_PRESETS, PAIR_RATIO_MAX, pairKey, samePair, VENUE_SHORT_NAME,
} from '../../../src/crossex/pair.ts';
import { isTradingVenue, type CatalogItem, type CatalogResponse, type LegSide, type PairConfig, type Venue } from '../../../src/crossex/types.ts';
import { useCrossCatalogGuard } from '../arbitrage/cross-tab.ts';
import { api } from '../api.ts';
import { readAccessDenied } from '../live-resource.ts';

interface LegDraft {
  venue: Venue;
  symbol: string;
  side: LegSide;
  query: string;
}

function contractLabel(item: CatalogItem) {
  const name = item.base + '/' + item.quote + ' · ' + item.symbol;
  if (!isTradingVenue(item.venue)) return name + ' · 仅供查看行情';
  const margin = item.supportCross ? ' · 全仓' : ' · 仅逐仓';
  const title = name + ' · ' + item.defaultLeverage + '×' + margin;
  if (item.venue === 'HYPERLIQUID') return title + (item.tag === '' ? ' · 主盘限价交易' : ' · 分市场仅供查看行情');
  if (item.venue === 'LIGHTER' || item.venue === 'ASTER') return title + ' · 限价交易';
  return title + (item.supportRpi ? ' · RPI' : '');
}

function useCatalogSearch(venue: Venue, query: string, refreshNonce: number) {
  const refreshed = useRef(refreshNonce);
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [stale, setStale] = useState(false);
  useCrossCatalogGuard(denied);
  useEffect(() => {
    const ctrl = new AbortController();
    setStale(false);
    const timer = setTimeout(async () => {
      setLoading(true);
      setError(null);
      setDenied(false);
      setStale(false);
      try {
        const qs = new URLSearchParams({ venue, limit: '80' });
        if (query.trim()) qs.set('q', query.trim());
        if (refreshNonce !== refreshed.current) qs.set('refresh', '1');
        const res = await api<CatalogResponse>('/api/crossex/catalog?' + qs.toString(), { signal: ctrl.signal, timeoutMs: 20_000 });
        if (ctrl.signal.aborted) return;
        refreshed.current = refreshNonce;
        setItems(res.items ?? []);
        setError(res.error);
        setStale(Boolean(res.stale));
      } catch (err) {
        if (!ctrl.signal.aborted) {
          setItems([]);
          setStale(false);
          setDenied(readAccessDenied(err));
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
  }, [venue, query, refreshNonce]);
  return { items: items.filter(item => item.venue === venue), loading, error, stale };
}

function LegPicker({
  title,
  value,
  onChange,
  refreshNonce,
}: {
  title: string;
  value: LegDraft;
  onChange: (next: LegDraft) => void;
  refreshNonce: number;
}) {
  const { items, loading, error, stale } = useCatalogSearch(value.venue, value.query, refreshNonce);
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
        {MARKET_SUPPORTED_VENUES.map(v => <option key={v} value={v}>{VENUE_SHORT_NAME[v]} ({v}){!isTradingVenue(v) && ' · 只读'}</option>)}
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
          {contractLabel(it)}
        </option>
      ))}
    </select>
    {!isTradingVenue(value.venue) && <small className="muted">{VENUE_SHORT_NAME[value.venue]} 仅供查看行情</small>}
    {selectedItem && isTradingVenue(value.venue) && !selectedItem.supportCross && (
      <small className="cx-warn">仅逐仓，不与全仓互抵保证金</small>
    )}
    {error && <small className="cx-warn">{error}</small>}
  </div>;
}

export function CrossExCustomPairPanel({
  pair,
  onSelect,
  onClose,
}: {
  pair: PairConfig;
  onSelect: (next: PairConfig) => void;
  onClose: () => void;
}) {
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [legA, setLegA] = useState<LegDraft>({ venue: pair.legA.venue, symbol: pair.legA.symbol, side: pair.legA.side, query: '' });
  const [legB, setLegB] = useState<LegDraft>({ venue: pair.legB.venue, symbol: pair.legB.symbol, side: pair.legB.side, query: '' });
  const [ratioMode, setRatioMode] = useState<'qty' | 'notional'>(pair.ratioMode);
  const [ratio, setRatio] = useState(pair.ratio);
  const [customErr, setCustomErr] = useState<string | null>(null);
  const sizes = ratioMode === 'qty' ? pepeUnits(legA.symbol, legB.symbol) : null;

  function applyCustom() {
    const cleanRatio = sizes?.ratio ?? ratio.trim();
    if (!legA.symbol || !legB.symbol
      || parseSymbolInfo(legA.symbol)?.venue !== legA.venue || parseSymbolInfo(legB.symbol)?.venue !== legB.venue) {
      setCustomErr('请先为两条腿各选一个合约');
      return;
    }
    if (legA.symbol === legB.symbol) {
      setCustomErr('两条腿不能选择完全相同的合约');
      return;
    }
    if (!/^\d{1,6}(?:\.\d{1,6})?$/.test(cleanRatio) || Number(cleanRatio) <= 0 || (!sizes && Number(cleanRatio) > PAIR_RATIO_MAX)) {
      setCustomErr(`配比须为 0 至 ${PAIR_RATIO_MAX} 之间的正数`);
      return;
    }
    if (sizes && legA.side === legB.side) {
      setCustomErr('PEPE 数量配对须一多一空');
      return;
    }
    const [rawWhole = '0', rawFrac = ''] = cleanRatio.split('.');
    const normWhole = rawWhole.replace(/^0+(?=\d)/, '');
    const normFrac = rawFrac.replace(/0+$/, '');
    const canonicalRatio = normFrac ? `${normWhole}.${normFrac}` : normWhole;
    const next: PairConfig = {
      id: `custom-${legA.symbol}-${legA.side}-${legB.symbol}-${legB.side}-${ratioMode}-${canonicalRatio}`,
      legA: { venue: legA.venue, symbol: legA.symbol, side: legA.side },
      legB: { venue: legB.venue, symbol: legB.symbol, side: legB.side },
      ratioMode,
      ratio: canonicalRatio,
    };
    const matched = PAIR_PRESETS.find(p => samePair(p, next));
    setCustomErr(null);
    onClose();
    onSelect(matched ?? next);
  }

  return <div className="cx-custom-panel" data-pair-key={pairKey(pair)}>
    <div className="cx-custom-legs">
      <LegPicker title="主腿 A（先发/挂单腿）" value={legA} onChange={setLegA} refreshNonce={refreshNonce} />
      <button
        type="button"
        className="button secondary"
        aria-label="互换两条腿"
        onClick={() => { setLegA(legB); setLegB(legA); }}
      >
        <ArrowLeftRight size={14} aria-hidden="true" />
      </button>
      <LegPicker title="对冲腿 B（自动配平腿）" value={legB} onChange={setLegB} refreshNonce={refreshNonce} />
    </div>
    <div className="cx-custom-ratio">
      <div className="cx-seg" role="group" aria-label="配比方式">
        <button type="button" aria-pressed={ratioMode === 'notional'} onClick={() => { if (sizes) setRatio('1'); setRatioMode('notional'); }}>按名义比例（如 1:3）</button>
        <button type="button" aria-pressed={ratioMode === 'qty'} onClick={() => setRatioMode('qty')}>按等股比例（如 1:1）</button>
      </div>
      <label>
        腿B / 腿A 倍数
        <input maxLength={12} inputMode="decimal" readOnly={!!sizes} value={sizes?.ratio ?? ratio} onChange={e => setRatio(e.target.value)} />
      </label>
      <button type="button" className="button secondary" onClick={() => setRefreshNonce(n => n + 1)}>
        <RefreshCw size={13} aria-hidden="true" />刷新目录
      </button>
      <button type="button" className="button secondary" onClick={onClose}>取消</button>
      <button type="button" className="button primary" onClick={applyCustom}>应用组合</button>
    </div>
    {customErr && <small className="cx-warn" role="alert">{customErr}</small>}
    <small className="muted">Gate CrossEx 永续 · {MARKET_SUPPORTED_VENUES.length} 家交易所。Deribit、Kraken 仅供查看行情。</small>
  </div>;
}
