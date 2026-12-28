import { useCallback, useEffect, useRef, useState } from 'react';

// 只用于列表筛选。字符串用于搜索，枚举按首项取默认值。
type Option = string | number | null;
type Fields = Record<string, boolean | string | readonly [Option, ...Option[]] | ((value: string) => string)>;
type FilterValues<F extends Fields> = {
  -readonly [K in keyof F]: F[K] extends readonly Option[] ? F[K][number] : F[K] extends boolean ? boolean : string;
};

export function filterText(maxLength: number, pattern?: RegExp) {
  return (value: string) => value.length <= maxLength && !/[\x00-\x1f\x7f]/.test(value) && (!pattern || pattern.test(value)) ? value : '';
}

export function parseListFilters<const F extends Fields>(fields: F, raw: unknown): FilterValues<F> {
  const saved = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return Object.fromEntries(Object.entries(fields).map(([key, field]) => {
    const value = saved[key];
    if (typeof field === 'boolean') return [key, typeof value === 'boolean' ? value : field];
    if (typeof field === 'function') return [key, typeof value === 'string' ? field(value) : ''];
    if (typeof field === 'string') return [key, typeof value === 'string' && value.length <= 256 ? value : field];
    return [key, field.some(option => option === value) ? value : field[0]];
  })) as FilterValues<F>;
}

const storageKey = (list: string) => `tp.filters.${list}.v1`;

/** 父列表恢复默认或切换主窗口时，清除即将卸载或已折叠的详情偏好。 */
export function clearListFilters(list: string) {
  try { localStorage.removeItem(storageKey(list)); } catch { /* 存储受限 */ }
}

/** 每个列表使用固定的独立键。首次读取不回写，避免其他标签页或响应式默认值覆盖已选条件。 */
export function useListFilters<const F extends Fields>(list: string, fields: F) {
  const key = storageKey(list);
  const [schema] = useState(fields);
  const [value, setValue] = useState(() => {
    let saved: unknown;
    try { saved = JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { /* 存储受限或旧值损坏 */ }
    return parseListFilters(schema, saved);
  });
  const previous = useRef(value);
  useEffect(() => {
    if (value === previous.current) return;
    previous.current = value;
    try { localStorage.setItem(key, JSON.stringify(parseListFilters(schema, value))); } catch { /* 本次仍可筛选 */ }
  }, [key, value, schema]);
  const change = useCallback((patch: Partial<FilterValues<F>>) => {
    setValue(current => ({ ...current, ...patch }));
  }, []);
  return [value, change] as const;
}
