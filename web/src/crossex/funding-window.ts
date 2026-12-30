// 两个入口按 useLiveResource 的同一查询键共享核对状态，最后一个入口关闭即释放。
type FundingWindow = { readers: number; checking: number; generation: symbol };
const windows = new Map<string, FundingWindow>();

export function watchFundingWindow(scope: string, checking: boolean) {
  const current = windows.get(scope) ?? { readers: 0, checking: 0, generation: Symbol() };
  windows.set(scope, current);
  current.readers++;
  if (checking) {
    current.checking++;
    current.generation = Symbol();
  }
  return () => {
    if (checking) current.checking--;
    if (--current.readers === 0) windows.delete(scope);
  };
}

// 只在发起查询时取得代次。待核期间发出的请求不能在回包时补领。
export function fundingGeneration(scope: string) {
  const current = windows.get(scope);
  return current && !current.checking ? current.generation : undefined;
}
