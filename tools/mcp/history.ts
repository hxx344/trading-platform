interface ValidatedSeriesMeta {
  key: 'time' | 'at';
  length: number;
  firstItem: unknown;
  lastItem: unknown;
  monotonic: boolean;
}

const validatedSeriesCache = new WeakMap<readonly unknown[], ValidatedSeriesMeta>();

// Filter before sampling. Never split a timestamp, even across two series.
export function historyPage(
  raw: Record<string, unknown>, fields: readonly string[], key: 'time' | 'at', after: number,
  maxRows: number, budget: number, error: (message: string) => Error,
): Record<string, unknown> {
  if (typeof maxRows !== 'number' || !Number.isSafeInteger(maxRows) || maxRows < 1) {
    throw error('分页行数须为正整数');
  }
  const result: Record<string, unknown> = { ...raw };
  if (fields.length === 1) {
    const field = fields[0]!;
    const list = raw[field];
    if (!Array.isArray(list)) throw error(`历史缺少 ${field}，无法增量读取`);
    let monotonic = true;
    const cached = validatedSeriesCache.get(list);
    if (
      cached
      && cached.key === key
      && cached.length === list.length
      && cached.firstItem === list[0]
      && cached.lastItem === list[list.length - 1]
    ) {
      monotonic = cached.monotonic;
    } else {
      let prev = -1;
      for (let i = 0; i < list.length; i++) {
        const item = list[i] as Record<string, unknown> | null | undefined;
        const time = item?.[key];
        if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < 0) {
          throw error(`${field} 缺少有效的毫秒时间`);
        }
        if (time < prev) monotonic = false;
        prev = time;
      }
      validatedSeriesCache.set(list, {
        key,
        length: list.length,
        firstItem: list[0],
        lastItem: list[list.length - 1],
        monotonic,
      });
    }
    if (monotonic) {
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (((list[mid] as Record<string, number>)[key]!) <= after) lo = mid + 1;
        else hi = mid;
      }
      const available = list.length - lo;
      const out: unknown[] = [];
      result[field] = out;
      let bytes = Buffer.byteLength(JSON.stringify(result)) + 256;
      let idx = lo;
      while (idx < list.length && out.length < maxRows) {
        let end = idx;
        const groupTime = (list[idx] as Record<string, number>)[key]!;
        let groupBytes = 0;
        while (end < list.length && (list[end] as Record<string, number>)[key] === groupTime) {
          groupBytes += Buffer.byteLength(JSON.stringify(list[end++]) ?? 'null') + 1;
        }
        if (bytes + groupBytes > budget || (out.length > 0 && out.length + (end - idx) > maxRows)) break;
        bytes += groupBytes;
        for (; idx < end; idx++) out.push(list[idx]);
      }
      if (!out.length && available > 0) throw error('同一时刻的历史记录超过预算，请缩小时间窗口');
      const through = out.length ? (out[out.length - 1] as Record<string, number>)[key]! : after;
      return {
        ...result,
        incremental: { after, through, returned: out.length, available, hasMore: out.length < available, unit: 'ms' },
      };
    }
  }
  const rows: { field: string; time: number; item: unknown }[] = [];
  for (const field of fields) {
    const list = raw[field];
    if (!Array.isArray(list)) throw error(`历史缺少 ${field}，无法增量读取`);
    result[field] = [];
    for (const item of list) {
      const time: unknown = (item as Record<string, unknown> | null | undefined)?.[key];
      if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < 0) throw error(`${field} 缺少有效的毫秒时间`);
      if (time > after) rows.push({ field, time, item });
    }
  }
  rows.sort((a, b) => a.time - b.time);
  let bytes = Buffer.byteLength(JSON.stringify(result)) + 256;
  let n = 0;
  while (n < rows.length && n < maxRows) {
    let end = n;
    let groupBytes = 0;
    while (end < rows.length && rows[end]!.time === rows[n]!.time) {
      groupBytes += Buffer.byteLength(JSON.stringify(rows[end++]!.item) ?? 'null') + 1;
    }
    if (bytes + groupBytes > budget || (n > 0 && end > maxRows)) break;
    bytes += groupBytes;
    for (; n < end; n++) (result[rows[n]!.field] as unknown[]).push(rows[n]!.item);
  }
  if (!n && rows.length) throw error('同一时刻的历史记录超过预算，请缩小时间窗口');
  const through = n ? rows[n - 1]!.time : after;
  return { ...result, incremental: { after, through, returned: n, available: rows.length, hasMore: n < rows.length, unit: 'ms' } };
}
