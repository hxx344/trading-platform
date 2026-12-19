// 浏览器端 AbortSignal 组合替代实现（供 Vite 替换共享模块间接引入的 src/any-signal.mjs，避免 node:events 警告）。
export function anySignal(
  sources: readonly (AbortSignal | null | undefined)[],
  timeoutMs?: number,
): AbortSignal {
  const list = sources.filter((s): s is AbortSignal => Boolean(s));
  if (timeoutMs !== undefined) {
    list.push(AbortSignal.timeout(timeoutMs));
  }
  if (list.length === 0) return new AbortController().signal;
  if (list.length === 1) return list[0]!;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const controller = new AbortController();
  for (const source of list) {
    if (source.aborted) {
      controller.abort(source.reason);
      return controller.signal;
    }
  }
  const onAbort = (event: Event) => {
    const target = event.target as AbortSignal;
    for (const source of list) source.removeEventListener('abort', onAbort);
    controller.abort(target.reason);
  };
  for (const source of list) source.addEventListener('abort', onAbort, { once: true });
  return controller.signal;
}
