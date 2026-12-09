// The "load earlier records" button under a paged history (the log page and the dependency history).

export function More({ more, loading, error, onMore }: { more: boolean; loading: boolean; error: string | null; onMore: () => void }) {
  if (!more && !error) return null;
  return <div className="form-actions">
    {more ? <button type="button" className="button secondary" data-slot="button" disabled={loading} onClick={onMore}>{loading ? '读取中…' : '加载更早的记录'}</button> : null}
    {error ? <span className="danger">读取失败：{error}</span> : null}
  </div>;
}
