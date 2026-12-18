import { useId, useState } from 'react';
import type { PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import {
  prepareNativeSpreadImport,
  prepareVarNativeSpreadImport,
  type NativeSpreadImportOptions,
  type VarNativeSpreadImportMeta,
} from './native-spread-form.ts';
import { withoutMonitorLink } from '../monitor/monitor-link.ts';
export type { NativeSpreadImportOptions, VarNativeSpreadImportMeta } from './native-spread-form.ts';

export function NativeSpreadImportButton({ row, pairLabel, options, readNow, varMeta }: {
  row: PerpetualSpread;
  pairLabel: string;
  options: NativeSpreadImportOptions;
  readNow: () => number;
  varMeta?: VarNativeSpreadImportMeta;
}) {
  const reasonId = useId();
  const [clickFailure, setClickFailure] = useState<{ reason: string; at: number } | null>(null);
  const evaluate = (at: number) => varMeta
    ? prepareVarNativeSpreadImport(varMeta, { connected: options.connected, now: at })
    : prepareNativeSpreadImport(row, { ...options, now: at });
  const selection = evaluate(options.now);
  const reason = selection.reason ?? (clickFailure && options.now < clickFailure.at ? clickFailure.reason : null);
  return <div className="scanner-native-import" data-native-spread-import="">
    <button type="button" disabled={Boolean(reason)} aria-label={`导入原生套利：${pairLabel}`} aria-describedby={reason ? reasonId : undefined} onClick={event => {
      event.stopPropagation();
      // A retained detail row can expire between the last render and this click.
      const at = readNow(), current = evaluate(at);
      if (current.reason !== null) { setClickFailure({ reason: current.reason, at }); return; }
      setClickFailure(null);
      const url = new URL(withoutMonitorLink(location.href));
      url.hash = current.href;
      history.pushState(null, '', url);
      window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    }}>原生套利</button>
    {reason ? <small id={reasonId}>{reason}</small> : null}
  </div>;
}
