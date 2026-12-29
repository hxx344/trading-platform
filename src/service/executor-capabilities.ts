import type { nativeSpreadModule } from '../native-spread/module.ts';

type NativeExecution = Parameters<typeof nativeSpreadModule>[0];

export function nativeSpreadExecution(executor: NativeExecution): NativeExecution {
  const { nativeConfigured, nativeRequestStatus, nativeState, refreshNativePortfolio, acknowledgeNativeAdl, markNativeManual, nativePreview,
    startNative, pauseNative, previewNativeControl, confirmNativeControl, stopNative, nativeLoop } = executor;
  return { nativeConfigured, nativeRequestStatus, nativeState, refreshNativePortfolio, acknowledgeNativeAdl, markNativeManual, nativePreview,
    startNative, pauseNative, previewNativeControl, confirmNativeControl, stopNative, nativeLoop };
}

/** Validate the actual capabilities crossing the factory boundary using the canonical projection. */
function verifyExecutionProjection<Execution extends object>(name: string, supplied: Execution, declared: Execution): Execution {
  for (const [key, callback] of Object.entries(declared)) {
    if (!Object.hasOwn(supplied, key) || typeof callback !== 'function') throw new Error(`${name} 缺少可调用能力：${key}`);
  }
  for (const key of Reflect.ownKeys(supplied)) {
    if (!Object.hasOwn(declared, key)) throw new Error(`${name} 绑定了未声明的能力：${String(key)}`);
  }
  return supplied;
}

export function verifyNativeSpreadExecution(execution: NativeExecution): NativeExecution {
  return verifyExecutionProjection('原生跨所执行', execution, nativeSpreadExecution(execution));
}
