import { lazy, Suspense, useState } from 'react';
import { Plus } from 'lucide-react';
import { PAIR_PRESETS, pairKey, samePair } from '../../../src/crossex/pair.ts';
import type { PairConfig } from '../../../src/crossex/types.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';

const CrossExCustomPairPanel = lazy(() => import('./CrossExCustomPairPanel.tsx').then(m => ({ default: m.CrossExCustomPairPanel })));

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
  const isPreset = PAIR_PRESETS.some(p => samePair(p, pair));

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
        onClick={() => setOpen(prev => !prev)}
      >
        <Plus size={12} aria-hidden="true" /> 自定义
      </button>
    </div>
    {open && (
      <LazyBoundary what="自定义双腿选择器" className="panel-note err" onDismiss={() => setOpen(false)} dismissLabel="关闭">
        <Suspense fallback={<small className="muted" role="status">正在载入自定义组合目录…</small>}>
          <CrossExCustomPairPanel key={pairKey(pair)} pair={pair} onSelect={onSelect} onClose={() => setOpen(false)} />
        </Suspense>
      </LazyBoundary>
    )}
  </section>;
}
