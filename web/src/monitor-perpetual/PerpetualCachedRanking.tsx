import { useEffect, useMemo, useRef, useState } from 'react';
import type { PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import type { PerpetualSnapshot } from '../../../src/vendor/perpetual-types.ts';
import { createScannerDataPairSelector, scannerDataStabilityForRow, type PerpetualScannerDataReport } from '../../../src/vendor/perpetual-scanner-data.ts';
import { PREVIEW_RETIRED_KEY, RANKING_PREVIEW_KEY, SCANNER_RESET, scannerScope } from '../shared/scanner-cache-scope.ts';
import { checksum, MAX_RETENTION_MS } from './perpetual-scanner-store.ts';
import { fundingDifference } from './PerpetualShared.tsx';
import { scannerPercent, scannerPolarity } from './perpetual-scanner-parts.tsx';

interface PreviewRow {
  base: string;
  long: string;
  short: string;
  spread: number | null;
  net30: number | null;
  positive: number | null;
  contract: number;
}
interface Preview {
  scope: string;
  stream: string;
  criteria: number;
  savedAt: number;
  generatedAt: number;
  matched: number;
  total: number;
  pending: number;
  rows: PreviewRow[];
}
const date = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

export function criteriaId(criteria: unknown) {
  return checksum(JSON.stringify(criteria, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value));
}

function readPreview(): Preview | null {
  try {
    const raw = localStorage.getItem(RANKING_PREVIEW_KEY);
    if (!raw || raw.length > 65_536) return null;
    const { payload, check } = JSON.parse(raw);
    if (typeof payload !== 'string' || check !== checksum(payload)) return null;
    const saved: Preview = JSON.parse(payload);
    if (!saved.scope || saved.scope !== scannerScope() || typeof saved.stream !== 'string' || !saved.stream
      || ![saved.savedAt, saved.generatedAt, saved.criteria, saved.total, saved.pending, saved.matched].every(n => Number.isSafeInteger(n) && n >= 0)
      || saved.generatedAt > 8.64e15 || saved.savedAt > Date.now() || Date.now() - saved.savedAt >= MAX_RETENTION_MS
      || predatesWithdrawal(saved.savedAt, saved.generatedAt)
      || saved.total < saved.matched + saved.pending || !Array.isArray(saved.rows) || !saved.rows.length
      || saved.rows.length > Math.min(30, saved.matched)) return null;
    return saved.rows.every(row => Number.isInteger(row.contract)
      && [row.base, row.long, row.short].every(s => typeof s === 'string' && s.length > 0 && s.length <= 320)
      && [row.spread, row.net30, row.positive].every(n => n === null || Number.isFinite(n))
      && (row.positive === null || (row.positive >= 0 && row.positive <= 1))) ? saved : null;
  } catch { return null; }
}

const leg = (quote: PerpetualSpread['long']) => quote.exchange + ':' + quote.symbol;
function contract(row: PerpetualSpread) {
  // Includes catalog identity, both listings and settlement terms. The
  // direction is separate because history uses a canonical pair.
  return checksum(JSON.stringify([leg(row.long), leg(row.short), createScannerDataPairSelector()([row])[0]]));
}

interface PreviewInput {
  criteria: number | null;
  data: PerpetualSnapshot | null;
  now: number;
  interrupted: boolean;
  total: number;
  matched: number;
  pending: number;
  candidates: PerpetualSpread[];
  leaders: PerpetualSpread[];
  report: PerpetualScannerDataReport | null;
}

function stillEligible(preview: Preview, candidates: PerpetualSpread[]) {
  const bases = new Set(preview.rows.map(row => row.base));
  const current = new Set(candidates.filter(row => bases.has(row.base)).map(contract));
  return preview.rows.every(row => current.has(row.contract));
}

function retirePreview(data: PerpetualSnapshot) {
  // Leave only a time boundary. A pagehide from an older tab must not
  // repopulate the empty slot after another tab has withdrawn its leaders.
  try {
    localStorage.setItem(PREVIEW_RETIRED_KEY, JSON.stringify({ at: Date.now(), generatedAt: data.generatedAt }));
  } catch { /* A full storage area can still remove the old preview. */ }
  try { localStorage.removeItem(RANKING_PREVIEW_KEY); } catch { /* Optional. */ }
}

function predatesWithdrawal(savedAt: number, generatedAt: number) {
  try {
    const retired = JSON.parse(localStorage.getItem(PREVIEW_RETIRED_KEY) ?? 'null');
    const age = Date.now() - retired?.at;
    return Number.isSafeInteger(retired?.at) && Number.isSafeInteger(retired?.generatedAt)
      && age >= 0 && age < MAX_RETENTION_MS && (savedAt <= retired.at || generatedAt < retired.generatedAt);
  } catch { return false; }
}

function savePreview(input: PreviewInput, scope: string, savedAt: number, flush = false) {
  const { data, criteria, total, matched, pending, now, report } = input;
  if (!data?.streamId || criteria === null || scannerScope() !== scope) return;
  try {
    const prior = readPreview();
    if (flush && (!prior || prior.stream !== data.streamId || prior.criteria !== criteria)) return;
    if (predatesWithdrawal(savedAt, data.generatedAt)) return;
    if (prior && (prior.savedAt > savedAt || prior.generatedAt > data.generatedAt)) return;
    if (!matched) {
      if (prior && (prior.stream !== data.streamId || (prior.criteria === criteria && (!pending || !stillEligible(prior, input.candidates))))) {
        retirePreview(data);
      }
      return;
    }
    const names = new Map(data.exchanges.map(e => [e.id, e.name]));
    const title = (quote: PerpetualSpread['long']) => (names.get(quote.exchange) || quote.exchange) + ' · ' + quote.symbol;
    const rows = input.leaders.map(row => {
      const rate = fundingDifference(row, now);
      const stability = scannerDataStabilityForRow(report, row, 720, now);
      const ready = stability?.status === 'ready' ? stability : null;
      return { base: row.base, long: title(row.long), short: title(row.short), contract: contract(row),
        spread: rate === null ? null : rate * 100, net30: ready?.netPercent ?? null, positive: ready?.metrics?.positiveRatio ?? null };
    });
    const saved: Preview = { scope, stream: data.streamId, generatedAt: data.generatedAt, criteria, savedAt, total, matched, pending, rows };
    const payload = JSON.stringify(saved);
    if (scannerScope() !== scope || predatesWithdrawal(savedAt, data.generatedAt)) return;
    localStorage.setItem(RANKING_PREVIEW_KEY, JSON.stringify({ payload, check: checksum(payload) }));
  } catch { /* The live table works without local storage. */ }
}

// This display-only object is never passed to ranking, quote inspection, depth
// verification, order entry, or the background readers.
export function useCachedRanking(input: PreviewInput) {
  const [scope, setScope] = useState(() => scannerScope(true));
  const [preview, setPreview] = useState(readPreview);
  const last = useRef<{ criteria: number; stream?: string; at: number; matched: number } | null>(null);
  const latest = useRef<{ input: PreviewInput; at: number } | null>(null);
  const { criteria, data, interrupted, now, matched, pending } = input;
  // A clock tick or a pagehide is not new evidence. In particular, two
  // tabs can have the same quote timestamp but different history reports.
  const observedAt = useMemo(() => Date.now(), [data?.streamId, data?.generatedAt, input.report?.generatedAt]);
  const live = !!data && (data.status === 'live' || data.status === 'partial') && now > 0 && now - data.generatedAt <= data.staleAfterMs;
  useEffect(() => {
    const reset = () => { latest.current = null; setScope(null); setPreview(null); };
    const flush = () => { if (scope && latest.current) savePreview(latest.current.input, scope, latest.current.at, true); };
    const withdrawn = (event: StorageEvent) => {
      if (event.key === RANKING_PREVIEW_KEY && event.newValue === null) {
        latest.current = null;
        setPreview(null);
      }
    };
    window.addEventListener(SCANNER_RESET, reset);
    window.addEventListener('pagehide', flush);
    window.addEventListener('storage', withdrawn);
    return () => {
      window.removeEventListener(SCANNER_RESET, reset);
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('storage', withdrawn);
      flush();
    };
  }, [scope]);
  useEffect(() => {
    if (!preview) return;
    const timer = window.setTimeout(() => setPreview(null), Math.max(0, preview.savedAt + MAX_RETENTION_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [preview]);
  useEffect(() => {
    if (!preview || !live) return;
    // The progress view must remain reachable even if all candidates stall.
    const timer = window.setTimeout(() => setPreview(null), 3000);
    return () => clearTimeout(timer);
  }, [preview, live]);
  useEffect(() => {
    if (!scope || criteria === null || interrupted || !live) { latest.current = null; return; }
    const at = Date.now();
    latest.current = { input, at: observedAt };
    if (matched && last.current?.criteria === criteria && last.current.stream === data.streamId && last.current.matched === matched && at - last.current.at < 5_000) return;
    last.current = { criteria, stream: data.streamId, at, matched };
    savePreview(input, scope, observedAt);
  }, [input, scope, criteria, interrupted, live, matched, observedAt]);

  // Until current quotes arrive only the time-stamped read-only view can
  // appear. Once known, a withdrawn/relisted leader invalidates that view.
  const waiting = !data || (data.streamId === preview?.stream && live && !matched && pending > 0 && !interrupted);
  const visible = !!preview && criteria === preview.criteria && waiting && (!data || stillEligible(preview, input.candidates));
  useEffect(() => {
    if (preview && data && (data.streamId !== preview.stream || (live && criteria === preview.criteria && !matched && !stillEligible(preview, input.candidates)))) {
      // Retire only the preview we actually saw. Another tab may already
      // have replaced it with a newer one while this page was connecting.
      const stored = readPreview();
      if (stored && stored.stream === preview.stream && stored.scope === preview.scope && stored.criteria === preview.criteria
        && stored.savedAt === preview.savedAt && stored.generatedAt === preview.generatedAt) {
        retirePreview(data);
      }
    }
    if (preview && (data && !waiting || criteria !== null && !visible)) setPreview(null);
  }, [preview, data, waiting, visible, criteria, live, matched, input.candidates]);
  return visible ? preview : null;
}

export function CachedRanking({ preview, interrupted }: { preview: Preview; interrupted: boolean }) {
  const percent = (n: number | null) => <strong className={scannerPolarity(n)}>{scannerPercent(n)}</strong>;
  return <section className="scanner-cached" aria-label="上次资金费排行">
    <header>
      <strong>资金费排行 · 上次匹配 {preview.matched} / {preview.total} 组</strong>
      <span>北京时间 {date.format(preview.generatedAt)} · 只读快照{preview.pending > 0 ? ' · 当时待补 ' + preview.pending + ' 组' : ''}</span>
      <span role="status">{interrupted ? '行情连接中断，等待重连' : '正在更新行情和匹配结果'}</span>
    </header>
    <table>
      <thead><tr><th>币种</th><th>组合</th><th>资金费差 / 8h</th><th>30 天正日占比</th><th>30 天实际</th></tr></thead>
      <tbody>{preview.rows.map((row, index) => <tr key={index}>
        <td><b>{row.base}</b></td>
        <td><div><span className="positive">多</span> {row.long}</div><div><span className="negative">空</span> {row.short}</div></td>
        <td>{percent(row.spread)}</td>
        <td>{row.positive === null ? '—' : Math.round(row.positive * 100) + '%'}</td>
        <td>{percent(row.net30)}</td>
      </tr>)}</tbody>
    </table>
  </section>;
}
