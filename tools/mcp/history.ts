// Filter before sampling. Never split a timestamp, even across two series.
export function historyPage(
  raw: Record<string, unknown>, fields: readonly string[], key: 'time' | 'at', after: number,
  maxRows: number, budget: number, error: (message: string) => Error,
): Record<string, unknown> {
  const result = { ...raw };
  const rows: { field: string; time: number; item: unknown }[] = [];
  for (const field of fields) {
    const list = raw[field];
    if (!Array.isArray(list)) throw error(`历史缺少 ${field}，无法增量读取`);
    result[field] = [];
    for (const item of list) {
      const time: unknown = item?.[key];
      if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < 0) throw error(`${field} 缺少有效的毫秒时间`);
      if (time > after) rows.push({ field, time, item });
    }
  }
  rows.sort((a, b) => a.time - b.time);
  let bytes = Buffer.byteLength(JSON.stringify(result)) + 256;
  let n = 0;
  while (n < rows.length && n < maxRows) {
    let end = n;
    while (end < rows.length && rows[end].time === rows[n].time) {
      bytes += Buffer.byteLength(JSON.stringify(rows[end++].item)) + 1;
    }
    if (bytes > budget) break;
    for (; n < end; n++) (result[rows[n].field] as unknown[]).push(rows[n].item);
  }
  if (!n && rows.length) throw error('同一时刻的历史记录超过预算，请缩小时间窗口');
  const through = n ? rows[n - 1].time : after;
  return { ...result, incremental: { after, through, returned: n, available: rows.length, hasMore: n < rows.length, unit: 'ms' } };
}
