// 改编自 project-aggregation 工作台 src/live-resource.ts（提交 056e9c3）：增加订阅者的后台读取开关（background）。
// 只读页面共用的读取层：同一地址的多个订阅者共享一个请求和一份结果。
// 读取约定：
// - 同一 key 同时只有一个在途读取；间隔取所有订阅者的最小值，读取结束后再排下一次，不重叠。
// - 页面隐藏或离线时中止在途读取并暂停；恢复后立即读取，旧结果保留但状态不再是 ready。
//   有订阅者要求后台读取（background）的条目在页面隐藏时照常轮询，离线时仍暂停（如系统更新进行中，见 docs/update.md）。
// - 失败保留上次结果并报告错误，按原间隔重试；401 不再自动重试，由页面处理登录过期。
// - 写操作（commit、refresh）使之前发出的读取失效，迟到的旧响应不能覆盖写入结果（L089）。
// - 最后一个订阅者离开即中止读取和计时。只有明确指定 retain 的展示资源可在本页会话内复用。

export type ResourceStatus = 'loading' | 'ready' | 'error' | 'paused' | 'offline';
export type ResourceSnapshot<T> = {
  data: T | null; error: Error | null; status: ResourceStatus; receivedAt: number | null; cached?: boolean;
  // 仅表示同一订阅从正常显示到后台暂停、回前台复核的过程。不能据此认定数据仍有效。
  resuming?: boolean;
};
/** A pending retry keeps the last failure visible until a read actually succeeds. */
export const readFailure = (resource: Pick<ResourceSnapshot<unknown>, 'error' | 'status'>) =>
  resource.status === 'offline' ? '网络离线' : resource.error?.message ?? null;
export type DisplayRetention<T> = { fresh: (value: T, now: number) => boolean; history?: boolean };
export type ResourceSource<T> = { read: (signal: AbortSignal) => Promise<T>; intervalMs: number | null; retain?: DisplayRetention<T>; background?: boolean; clearOnError?: (error: unknown) => boolean };
export type Subscription = (() => void) & { retune: (intervalMs: number | null) => void; setBackground: (background: boolean) => void };

export type ResourceEnvironment = {
  now: () => number;
  hidden: () => boolean;
  online: () => boolean;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  // 订阅可见性、网络与页面恢复事件；返回取消函数。
  listen: (wake: () => void) => () => void;
};

type Subscriber = { intervalMs: number | null; background: boolean; listener: (snapshot: ResourceSnapshot<unknown>) => void };
type Entry = {
  clearOnError?: (error: unknown) => boolean;
  read: (signal: AbortSignal) => Promise<unknown>;
  retain?: DisplayRetention<unknown>;
  reuseUntil: number | null;
  subscribers: Set<Subscriber>;
  snapshot: ResourceSnapshot<unknown>;
  generation: number;
  request: { controller: AbortController; done: Promise<void> } | null;
  timer: unknown;
  lastAttemptAt: number | null;
  stopped: boolean;
  // 暂停时打断了读取（或还没读过）；一次性资源只有这种情况在恢复后重读。
  interrupted: boolean;
};

const httpStatus = (error: unknown) => (error as { status?: number } | null)?.status;
export const monitorGenerationChanged = (error: unknown) => httpStatus(error) === 409 && (error as { code?: unknown }).code === 'monitor_changed';
export const readAccessDenied = (error: unknown) => [401, 403, 404, 423].includes(httpStatus(error) ?? 0) || monitorGenerationChanged(error);
const empty = (): ResourceSnapshot<unknown> => ({ data: null, error: null, status: 'loading', receivedAt: null });
const MAX_RETAINED = 32, HISTORY_RETENTION_MS = 30 * 60_000;
type Retained = { snapshot: ResourceSnapshot<unknown>; nextReadAt: number; lastAttemptAt: number; history: boolean };

export function createResourceStore(env: ResourceEnvironment) {
  const entries = new Map<string, Entry>();
  const retained = new Map<string, Retained>();
  let unlisten: (() => void) | null = null;
  const background = (entry: Entry) => {
    for (const subscriber of entry.subscribers) if (subscriber.background) return true;
    return false;
  };
  const readable = (entry: Entry) => env.online() && (!env.hidden() || background(entry));
  const foreground = () => !env.hidden() && env.online();
  const releaseEnvironment = () => {
    if (!entries.size && !retained.size) { unlisten?.(); unlisten = null; }
  };
  const interval = (entry: Entry) => {
    let min: number | null = null;
    for (const subscriber of entry.subscribers) if (subscriber.intervalMs !== null) min = min === null ? subscriber.intervalMs : Math.min(min, subscriber.intervalMs);
    return min;
  };
  const publish = (entry: Entry, next: Partial<ResourceSnapshot<unknown>>) => {
    const { resuming: _previous, ...snapshot } = entry.snapshot;
    entry.snapshot = { ...snapshot, ...next };
    for (const subscriber of [...entry.subscribers]) subscriber.listener(entry.snapshot);
  };
  const cancel = (entry: Entry) => {
    entry.generation++;
    entry.request?.controller.abort();
    entry.request = null;
    env.clearTimer(entry.timer); entry.timer = undefined;
  };
  const schedule = (key: string, entry: Entry) => {
    env.clearTimer(entry.timer); entry.timer = undefined;
    const ms = interval(entry);
    if (ms === null || entry.stopped || entry.request || !readable(entry)) return;
    const wait = entry.lastAttemptAt === null ? 0 : Math.max(0, Math.min(entry.lastAttemptAt + ms, entry.reuseUntil ?? Infinity) - env.now());
    entry.timer = env.setTimer(() => { entry.timer = undefined; void start(key, entry, 'poll'); }, wait);
  };
  const start = (key: string, entry: Entry, reason: 'explicit' | 'poll' | 'resume' = 'explicit'): Promise<void> => {
    if (entries.get(key) !== entry) return Promise.resolve();
    // 不可读时记下这次显式要求的重读（如写入后的 refresh），恢复后补读，不能被吞掉。
    if (!readable(entry)) { entry.stopped = false; entry.interrupted = true; suspend(entry, false); return Promise.resolve(); }
    cancel(entry);
    entry.reuseUntil = null;
    entry.stopped = false; entry.interrupted = false;
    const version = entry.generation;
    // 先登记在途请求再发起读取：读取函数同步抛错时也不会留下无人清理的请求标记。
    const request = { controller: new AbortController(), done: Promise.resolve() };
    entry.request = request;
    entry.lastAttemptAt = env.now();
    if (reason !== 'poll' || entry.snapshot.status !== 'ready' || entry.snapshot.cached || entry.snapshot.data === null) {
      // 无数据的失败页在标签切回期间保留原错误与重试入口。显式刷新仍有加载反馈。
      const failedView = reason === 'resume' && entry.snapshot.status === 'paused' && entry.snapshot.data === null && entry.snapshot.error;
      publish(entry, { status: failedView ? 'error' : 'loading', resuming: reason === 'resume' && entry.snapshot.resuming });
    }
    request.done = (async () => {
      let value: unknown, failure: unknown, ok = false;
      try { value = await entry.read(request.controller.signal); ok = true; } catch (error) { failure = error; }
      if (request.controller.signal.aborted || version !== entry.generation || entry.request !== request || entries.get(key) !== entry) return;
      entry.request = null;
      if (ok) publish(entry, { data: value, error: null, status: 'ready', receivedAt: env.now(), cached: false });
      else {
        entry.stopped = httpStatus(failure) === 401;
        publish(entry, { ...(readAccessDenied(failure) || entry.clearOnError?.(failure) ? empty() : {}), error: failure instanceof Error ? failure : new Error('读取失败，请稍后重试。'), status: 'error' });
      }
      schedule(key, entry);
    })();
    return request.done;
  };
  const suspend = (entry: Entry, visibility = true) => {
    if (entry.request || entry.lastAttemptAt === null) entry.interrupted = true;
    cancel(entry);
    const status: ResourceStatus = env.online() ? 'paused' : 'offline';
    const previous = entry.snapshot;
    const resuming = visibility && status === 'paused' && previous.data !== null && !previous.cached
      && !previous.error && (previous.status === 'ready' || !!previous.resuming);
    if (previous.status !== status || !!previous.resuming !== resuming) publish(entry, { status, resuming });
  };
  // 新订阅者或更短的间隔：按当前最小间隔判断是否已到期，到期立即读，否则重排计时器。
  const catchUp = (key: string, entry: Entry) => {
    if (entry.request || entry.stopped) return;
    const ms = interval(entry);
    if (entry.lastAttemptAt === null || ms !== null && env.now() - entry.lastAttemptAt >= ms) void start(key, entry);
    else schedule(key, entry);
  };
  // 可见性、网络或后台开关变化后按当前条件恢复或暂停一个条目。
  const revive = (key: string, entry: Entry) => {
    // 尚未被组件订阅的预取孤儿条目不通过 revive 重拉；切后台/离线时直接取消并回收，避免泄漏监听与计时器。
    if (entry.subscribers.size === 0) {
      if (!foreground()) {
        cancel(entry);
        entries.delete(key);
        releaseEnvironment();
      }
      return;
    }
    if (!readable(entry)) { suspend(entry); return; }
    const suspended = entry.snapshot.status === 'paused' || entry.snapshot.status === 'offline';
    // 登录过期后不自动重试，恢复前台时仍显示为读取失败。
    if (entry.stopped) { if (suspended) publish(entry, { status: 'error' }); return; }
    if (entry.request) return;
    const ms = interval(entry);
    // 后台计时器可能被浏览器节流：恢复前台时补读已到期的资源；轮询资源暂停后一律重读。
    if (suspended && (ms !== null || entry.interrupted) || ms !== null && (entry.lastAttemptAt === null || env.now() - entry.lastAttemptAt >= ms)) void start(key, entry, 'resume');
    else if (suspended) publish(entry, { status: entry.snapshot.error ? 'error' : 'ready' });
    else schedule(key, entry);
  };
  const wake = () => {
    if (!foreground()) {
      for (const [key, saved] of retained) {
        if (saved.history) saved.nextReadAt = 0;
        else retained.delete(key);
      }
      releaseEnvironment();
    }
    for (const [key, entry] of entries) revive(key, entry);
  };

  const remember = (key: string, entry: Entry, intervalMs: number | null) => {
    const { retain, snapshot, lastAttemptAt } = entry;
    if (!retain || intervalMs === null || lastAttemptAt === null || snapshot.data === null || snapshot.receivedAt === null) return;
    const now = env.now();
    if (now < snapshot.receivedAt || now - snapshot.receivedAt >= HISTORY_RETENTION_MS) return;
    const nextReadAt = !entry.request && snapshot.status === 'ready' && !snapshot.error && foreground() && retain.fresh(snapshot.data, now) ? Math.min(lastAttemptAt + intervalMs, entry.reuseUntil ?? Infinity) : 0;
    if (!retain.history && nextReadAt <= now) return;
    retained.set(key, { snapshot: { ...snapshot, cached: true }, nextReadAt, lastAttemptAt, history: retain.history === true });
    if (retained.size > MAX_RETAINED) retained.delete(retained.keys().next().value!);
  };

  return {
    peek<T>(key: string, retain?: DisplayRetention<T>): ResourceSnapshot<T> | null {
      const live = entries.get(key);
      if (live && live.snapshot.data !== null) return live.snapshot as ResourceSnapshot<T>;
      const saved = retained.get(key);
      if (!saved || !retain) return null;
      const now = env.now();
      const available = saved.snapshot.receivedAt != null && now >= saved.snapshot.receivedAt && now - saved.snapshot.receivedAt < HISTORY_RETENTION_MS;
      if (!available) return null;
      const fresh = foreground() && now < saved.nextReadAt && retain.fresh(saved.snapshot.data as T, now);
      return fresh || retain.history ? saved.snapshot as ResourceSnapshot<T> : null;
    },
    prefetch<T>(key: string, source: Pick<ResourceSource<T>, 'read' | 'retain'>): void {
      if (!foreground() || entries.has(key) || retained.has(key)) return;
      const entry: Entry = {
        read: source.read,
        retain: source.retain as DisplayRetention<unknown> | undefined,
        reuseUntil: null,
        subscribers: new Set(),
        snapshot: empty(),
        generation: 0,
        request: null,
        timer: undefined,
        lastAttemptAt: null,
        stopped: false,
        interrupted: false,
      };
      entries.set(key, entry);
      unlisten ??= env.listen(wake);
      void start(key, entry).finally(() => {
        if (entries.get(key) === entry && entry.subscribers.size === 0) {
          env.clearTimer(entry.timer);
          entry.timer = env.setTimer(() => {
            if (entries.get(key) === entry && entry.subscribers.size === 0) {
              cancel(entry);
              entries.delete(key);
              releaseEnvironment();
            }
          }, 5_000);
        }
      });
    },
    subscribe<T>(key: string, source: ResourceSource<T>, listener: (snapshot: ResourceSnapshot<T>) => void): Subscription {
      let entry = entries.get(key);
      if (!entry) {
        const saved = retained.get(key);
        retained.delete(key);
        const now = env.now();
        const available = saved?.snapshot.receivedAt != null && now >= saved.snapshot.receivedAt && now - saved.snapshot.receivedAt < HISTORY_RETENTION_MS;
        const fresh = available && foreground() && source.intervalMs !== null && now < Math.min(saved.nextReadAt, saved.lastAttemptAt + source.intervalMs) && source.retain?.fresh(saved.snapshot.data as T, now);
        const snapshot = fresh || (available && source.retain?.history) ? saved.snapshot : empty();
        entry = { read: source.read, clearOnError: source.clearOnError, retain: source.retain as DisplayRetention<unknown> | undefined, reuseUntil: fresh ? saved.nextReadAt : null, subscribers: new Set(), snapshot, generation: 0, request: null, timer: undefined, lastAttemptAt: fresh ? saved.lastAttemptAt : null, stopped: false, interrupted: false };
        entries.set(key, entry);
        unlisten ??= env.listen(wake);
      } else if (entry.subscribers.size === 0) {
        env.clearTimer(entry.timer);
        entry.timer = undefined;
        entry.read = source.read;
        entry.clearOnError = source.clearOnError;
        entry.retain = source.retain as DisplayRetention<unknown> | undefined;
      }
      const subscriber: Subscriber = { intervalMs: source.intervalMs, background: source.background === true, listener: listener as Subscriber['listener'] };
      entry.subscribers.add(subscriber);
      const current = entry;
      if (!readable(current)) suspend(current);
      // 暂停中的共享条目因本订阅者的后台读取变得可读：与开关后台读取同样恢复。
      else if (current.snapshot.status === 'paused' || current.snapshot.status === 'offline') revive(key, current);
      else catchUp(key, current);
      listener(current.snapshot as ResourceSnapshot<T>);
      const leave = () => {
        if (!current.subscribers.delete(subscriber)) return;
        // 留下的订阅者都不要求后台读取时，隐藏中的条目就此暂停。
        if (current.subscribers.size) { if (readable(current)) schedule(key, current); else suspend(current); return; }
        remember(key, current, subscriber.intervalMs);
        cancel(current); entries.delete(key);
        releaseEnvironment();
      };
      // 调整本订阅者的间隔（如探测运行中改为 3 秒），不中止在途读取、不丢弃结果。
      const retune = (ms: number | null) => {
        if (subscriber.intervalMs === ms || !current.subscribers.has(subscriber)) return;
        subscriber.intervalMs = ms;
        if (readable(current)) catchUp(key, current);
      };
      // 打开或关闭本订阅者的后台读取；页面隐藏时打开即补读一次并恢复轮询，关闭即暂停。
      const setBackground = (on: boolean) => {
        if (subscriber.background === on || !current.subscribers.has(subscriber)) return;
        subscriber.background = on;
        revive(key, current);
      };
      return Object.assign(leave, { retune, setBackground });
    },
    // Clear both retained copies and live requests. A late reply from the old scope cannot restore the data.
    invalidate(matches: (key: string) => boolean, error: Error | null, reload = false) {
      for (const key of retained.keys()) if (matches(key)) retained.delete(key);
      for (const [key, entry] of entries) {
        if (!matches(key)) continue;
        cancel(entry);
        entry.reuseUntil = null;
        entry.lastAttemptAt = reload ? null : env.now();
        entry.stopped = httpStatus(error) === 401;
        entry.interrupted = true;
        publish(entry, { ...empty(), error, status: error ? 'error' : 'paused', cached: false });
        if (reload) void start(key, entry);
        else schedule(key, entry);
      }
      releaseEnvironment();
    },
    resumeSession() {
      for (const [key, entry] of entries) if (entry.stopped && httpStatus(entry.snapshot.error) === 401) void start(key, entry);
    },
    // 立即重新读取：之前发出的读取作废，结束后恢复轮询。
    refresh(key: string): Promise<void> {
      const entry = entries.get(key);
      if (!entry) {
        if (retained.delete(key)) releaseEnvironment();
        return Promise.resolve();
      }
      return start(key, entry);
    },
    // 写操作返回的结果直接成为当前值；之前发出的读取作废，下一次轮询从现在起算。
    commit<T>(key: string, data: T) {
      const entry = entries.get(key);
      if (!entry) {
        const saved = retained.get(key);
        if (!saved) return;
        if (saved.history) {
          const now = env.now();
          retained.set(key, {
            ...saved,
            snapshot: { data, error: null, status: 'ready', receivedAt: now, cached: true },
            nextReadAt: -Infinity,
            lastAttemptAt: now,
          });
        } else {
          retained.delete(key);
          releaseEnvironment();
        }
        return;
      }
      cancel(entry);
      entry.reuseUntil = null;
      entry.stopped = false; entry.interrupted = false; entry.lastAttemptAt = env.now();
      publish(entry, { data, error: null, status: 'ready', receivedAt: env.now(), cached: false });
      schedule(key, entry);
    },
  };
}

export type ResourceStore = ReturnType<typeof createResourceStore>;
