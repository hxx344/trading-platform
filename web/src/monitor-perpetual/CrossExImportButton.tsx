import { useId, useState } from 'react';
import type { PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import { withoutMonitorLink } from '../monitor/monitor-link.ts';
import type { NativeSpreadImportOptions } from '../native-spread/native-spread-form.ts';
import { prepareCrossExImport } from './crossex-import.ts';

export function CrossExImportButton({ row, pairLabel, options, readNow }: {
  row: PerpetualSpread;
  pairLabel: string;
  options: NativeSpreadImportOptions;
  readNow: () => number;
}) {
  const reasonId = useId();
  const [failure, setFailure] = useState<{ at: number; reason: string } | null>(null);
  const selection = prepareCrossExImport(row, options);
  if (selection.href === null && selection.hidden) return null;
  const reason = selection.reason ?? (failure && options.now < failure.at ? failure.reason : null);
  const label = selection.marketOnly ? 'CrossEx 行情' : 'CrossEx';
  return <div className="scanner-native-import scanner-crossex">
    <button type="button" disabled={!!reason} aria-label={`导入${label}：${pairLabel}`} aria-describedby={reason ? reasonId : undefined}
      onClick={event => {
        event.stopPropagation();
        const at = readNow();
        const current = prepareCrossExImport(row, { ...options, now: at });
        if (current.reason !== null) { setFailure({ at, reason: current.reason }); return; }
        const url = new URL(withoutMonitorLink(location.href));
        url.hash = current.href;
        history.pushState(null, '', url);
        window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
      }}>{label}</button>
    {reason && <small id={reasonId}>{reason}</small>}
  </div>;
}
