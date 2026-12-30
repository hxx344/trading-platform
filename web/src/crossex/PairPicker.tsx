import { lazy, Suspense } from 'react';
import { pairKey } from '../../../src/crossex/pair.ts';
import type { PairConfig } from '../../../src/crossex/types.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';

const CrossExCustomPairPanel = lazy(() => import('./CrossExCustomPairPanel.tsx').then(m => ({ default: m.CrossExCustomPairPanel })));

export function PairPicker({ pair, disabled, onSelect, onClose }: {
  pair: PairConfig; disabled: boolean; onSelect: (next: PairConfig) => void; onClose: () => void;
}) {
  return <LazyBoundary what="自定义双腿选择器" className="panel-note err" onDismiss={onClose} dismissLabel="关闭">
    <Suspense fallback={<small className="muted" role="status">正在载入自定义组合目录…</small>}>
      <fieldset className="cx-picker" disabled={disabled}>
        <CrossExCustomPairPanel key={pairKey(pair)} pair={pair} onSelect={onSelect} onClose={onClose} />
      </fieldset>
    </Suspense>
  </LazyBoundary>;
}
