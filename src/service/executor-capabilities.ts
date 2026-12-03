import type { AsterLedgerHttpExecution } from '../aster/module-http.ts';
import type { Executor } from '../executor.ts';
import type { nativeSpreadModule } from '../native-spread/module.ts';

type NativeExecution = Parameters<typeof nativeSpreadModule>[0];

export function nativeSpreadExecution(executor: Pick<Executor, keyof NativeExecution>): NativeExecution {
  const { nativeConfigured, nativeRequestStatus, nativeState, refreshNativePortfolio, nativePreview, startNative, stopNative, nativeLoop } = executor;
  return { nativeConfigured, nativeRequestStatus, nativeState, refreshNativePortfolio, nativePreview, startNative, stopNative, nativeLoop };
}

export function asterLedgerExecution(executor: Pick<Executor, keyof AsterLedgerHttpExecution>): AsterLedgerHttpExecution {
  const { transferHistory, setTransferEnabled, setTransferConfig, adlHistory, setAdlConfig, restartAdl } = executor;
  return { transferHistory, setTransferEnabled, setTransferConfig, adlHistory, setAdlConfig, restartAdl };
}
