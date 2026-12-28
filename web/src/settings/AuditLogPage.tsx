import { filterText, useListFilters } from '../shared/use-list-filters.ts';
import './security-audit.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import type {
  AuditChainVerification,
  AuditExportResult,
  AuditLogEntry,
  AuditOutcome,
  AuditQueryResult,
} from '../../../src/security/types.ts';
import { api, ApiError } from '../api.ts';
import { stamp } from '../labels.ts';
import { Callout, StatePanel } from '../StateViews.tsx';
import {
  AUDIT_ACTION_PRESETS,
  buildAuditExportUrl,
  buildAuditQueryUrl,
  DEFAULT_AUDIT_FILTERS,
  outcomeBadgeClass,
  outcomeLabel,
  shortHash,
  type AuditFilterState,
  type AuditTimeWindow,
} from './security-audit-form.ts';

const PAGE_LIMIT = 50;
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

function triggerDownload(filename: string, mimeType: string, content: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function AuditLogPage({ onExpired }: { onExpired: () => void }) {
  const [applied, setApplied] = useListFilters('audit', {
    q: filterText(100), action: ['', ...AUDIT_ACTION_PRESETS.map(option => option.value)],
    outcome: ['', 'ok', 'denied', 'error'], window: ['all', '1h', '24h', '7d', '30d'],
  });
  const [draft, setDraft] = useState<AuditFilterState>(applied);
  const [items, setItems] = useState<AuditLogEntry[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [totalMatched, setTotalMatched] = useState<number | null>(null);
  const [chain, setChain] = useState<AuditChainVerification | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [exporting, setExporting] = useState<'csv' | 'json' | null>(null);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const reqSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const loadingMoreRef = useRef(false);
  const verifyingRef = useRef(false);
  const exportingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadFirstPage = useCallback(async (filters: AuditFilterState) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const id = ++reqSeq.current;
    loadingMoreRef.current = false;
    setLoading(true);
    setLoadingMore(false);
    setQueryError(null);
    try {
      const url = buildAuditQueryUrl(filters, { limit: PAGE_LIMIT });
      const data = await api<AuditQueryResult>(url, { signal: controller.signal });
      if (id !== reqSeq.current || controller.signal.aborted) return;
      setItems(data.items);
      setNextBefore(data.nextBefore);
      setTotalMatched(data.totalMatched);
      setChain(data.chain);
    } catch (failure) {
      if (id !== reqSeq.current || controller.signal.aborted || !mountedRef.current) return;
      if (failure instanceof ApiError && failure.status === 401) {
        onExpired();
        return;
      }
      setQueryError(errorText(failure));
    } finally {
      if (id === reqSeq.current) {
        if (abortRef.current === controller) abortRef.current = null;
        if (mountedRef.current) setLoading(false);
      }
    }
  }, [onExpired]);

  useEffect(() => {
    setItems([]);
    setNextBefore(null);
    setTotalMatched(null);
    void loadFirstPage(applied);
    return () => {
      reqSeq.current += 1;
      loadingMoreRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [applied, loadFirstPage]);

  const loadOlder = async () => {
    if (loading || loadingMoreRef.current || nextBefore === null) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const id = ++reqSeq.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setQueryError(null);
    try {
      const url = buildAuditQueryUrl(applied, { before: nextBefore, limit: PAGE_LIMIT });
      const data = await api<AuditQueryResult>(url, { signal: controller.signal });
      if (id !== reqSeq.current || controller.signal.aborted) return;
      setItems(prev => {
        // totalMatched 不含翻页游标。相对窗口滚动后，所有已读行都可能过期。
        if (data.totalMatched === 0) return [];
        const seen = new Set(prev.map(row => row.seq));
        return [...prev, ...data.items.filter(row => !seen.has(row.seq))];
      });
      setNextBefore(data.nextBefore);
      setTotalMatched(data.totalMatched);
      setChain(data.chain);
    } catch (failure) {
      if (id !== reqSeq.current || controller.signal.aborted || !mountedRef.current) return;
      if (failure instanceof ApiError && failure.status === 401) {
        onExpired();
        return;
      }
      setQueryError(errorText(failure));
    } finally {
      if (id === reqSeq.current) {
        if (abortRef.current === controller) abortRef.current = null;
        loadingMoreRef.current = false;
        if (mountedRef.current) setLoadingMore(false);
      }
    }
  };

  const verifyNow = async () => {
    if (verifyingRef.current) return;
    verifyingRef.current = true;
    setVerifying(true);
    setActionError(null);
    setNotice(null);
    try {
      const result = await api<AuditChainVerification>('/api/security/audit/verify', { body: {} });
      if (!mountedRef.current) return;
      setChain(result);
      setNotice(result.ok
        ? `哈希链完整：共复验 ${result.checkedCount} 条记录，未发现篡改或断号。`
        : `检测到篡改：序号 #${result.brokenAtSeq}（${result.reason ?? '哈希不匹配'}）。`);
    } catch (failure) {
      if (!mountedRef.current) return;
      if (failure instanceof ApiError && failure.status === 401) {
        onExpired();
        return;
      }
      setActionError(errorText(failure));
    } finally {
      verifyingRef.current = false;
      if (mountedRef.current) setVerifying(false);
    }
  };

  const exportFile = async (format: 'csv' | 'json') => {
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExporting(format);
    setActionError(null);
    setNotice(null);
    try {
      const result = await api<AuditExportResult>(buildAuditExportUrl(applied, format));
      if (!mountedRef.current) return;
      triggerDownload(result.filename, result.mimeType, result.content);
      setChain(result.chain);
      setNotice(`已导出 ${result.count} 条脱敏审计记录（${result.filename}）。`);
    } catch (failure) {
      if (!mountedRef.current) return;
      if (failure instanceof ApiError && failure.status === 401) {
        onExpired();
        return;
      }
      setActionError(errorText(failure));
    } finally {
      exportingRef.current = false;
      if (mountedRef.current) setExporting(null);
    }
  };

  const applyFilters = () => {
    setNotice(null);
    setApplied({ ...draft });
  };

  const resetFilters = () => {
    setNotice(null);
    setDraft(DEFAULT_AUDIT_FILTERS);
    setApplied(DEFAULT_AUDIT_FILTERS);
  };

  return <div className="audit-page" data-audit-page>
    <header className="wb-heading">
      <div>
        <h1>操作审计</h1>
        <p>只追加 SHA-256 哈希链审计流水 · 强制凭据脱敏 · 登录与全部写操作留痕</p>
      </div>
      <div className="wb-toolbar">
        <a className="button secondary" href="#/settings">安全加固设置</a>
        <button type="button" className="button secondary" disabled={loading} onClick={() => void loadFirstPage(applied)}>
          <RefreshCw size={14} aria-hidden="true" />刷新
        </button>
      </div>
    </header>

    {queryError ? <Callout tone="error">操作审计查询失败：{queryError}</Callout> : null}
    {actionError ? <Callout tone="error">操作审计请求失败：{actionError}</Callout> : null}
    {notice ? <Callout tone={chain && !chain.ok ? 'error' : 'info'}>{notice}</Callout> : null}

    {chain ? <section className={`audit-chain-banner ${chain.ok ? 'ok' : 'broken'}`} aria-label="哈希链完整性状态" data-audit-chain>
      <div className="audit-chain-main">
        {chain.ok ? <ShieldCheck size={20} aria-hidden="true" /> : <ShieldAlert size={20} aria-hidden="true" />}
        <div>
          <div className="audit-chain-title" data-audit-chain-status>
            {chain.ok ? '哈希链完整性校验通过（防篡改链完整）' : `哈希链完整性异常：序号 #${chain.brokenAtSeq ?? '未知'}`}
          </div>
          <div className="audit-chain-meta">
            <span>已核验 {chain.checkedCount} 条</span>
            <span>链头哈希：<code className="audit-chain-hash" title={chain.headHash ?? undefined}>{shortHash(chain.headHash, 16)}</code></span>
            <span>复验时间：{stamp(chain.verifiedAt)}</span>
            {!chain.ok && chain.reason ? <span>原因：{chain.reason}</span> : null}
          </div>
        </div>
      </div>
      <button type="button" className="button primary" data-audit-verify disabled={verifying} onClick={() => void verifyNow()}>
        {verifying ? '校验中…' : '立即校验哈希链'}
      </button>
    </section> : null}

    <div className="audit-kpi-grid">
      <div className="audit-kpi">
        <span>当前链总条数</span>
        <strong>{chain ? chain.checkedCount : '—'}</strong>
        <small>只追加表 audit_log</small>
      </div>
      <div className="audit-kpi">
        <span>筛选命中条数</span>
        <strong>{totalMatched ?? '—'}</strong>
        <small>{totalMatched === null ? (loading ? '正在查询…' : '未取得查询结果') : `当前已展示 ${items.length} 条`}</small>
      </div>
      <div className="audit-kpi">
        <span>最新序号</span>
        <strong>{chain?.lastSeq !== null && chain?.lastSeq !== undefined ? `#${chain.lastSeq}` : '—'}</strong>
        <small>首条序号 {chain?.firstSeq !== null && chain?.firstSeq !== undefined ? `#${chain.firstSeq}` : '—'}</small>
      </div>
      <div className="audit-kpi">
        <span>链头摘要</span>
        <strong title={chain?.headHash ?? undefined}>{shortHash(chain?.headHash, 12)}</strong>
        <small>SHA-256 逐行链接</small>
      </div>
    </div>

    <section className="panel" aria-label="审计流水列表">
      <div className="panel-heading">
        <h2>审计记录明细</h2>
        <div className="audit-filter-actions">
          <button type="button" className="button secondary" data-audit-export-csv disabled={exporting !== null} onClick={() => void exportFile('csv')}>
            <Download size={14} aria-hidden="true" />{exporting === 'csv' ? '导出中…' : '导出 CSV'}
          </button>
          <button type="button" className="button secondary" data-audit-export-json disabled={exporting !== null} onClick={() => void exportFile('json')}>
            <Download size={14} aria-hidden="true" />{exporting === 'json' ? '导出中…' : '导出 JSON'}
          </button>
        </div>
      </div>

      <form className="audit-filter-bar" data-audit-filters onSubmit={event => { event.preventDefault(); applyFilters(); }}>
        <label className="audit-filter-field wide" htmlFor="audit-filter-q">
          关键词（路径 / 摘要 / IP / 会话哈希）
          <input id="audit-filter-q" data-audit-q type="search" maxLength={100} placeholder="如 step_up_required、/api/security、127.0.0.1" value={draft.q} onChange={event => setDraft(prev => ({ ...prev, q: event.target.value }))} />
        </label>
        <label className="audit-filter-field" htmlFor="audit-filter-action">
          操作域
          <select id="audit-filter-action" data-audit-action value={draft.action} onChange={event => {
            const next = { ...draft, action: event.target.value };
            setNotice(null);
            setDraft(next);
            setApplied(next);
          }}>
            {AUDIT_ACTION_PRESETS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
        </label>
        <label className="audit-filter-field" htmlFor="audit-filter-outcome">
          结果
          <select id="audit-filter-outcome" data-audit-outcome value={draft.outcome} onChange={event => {
            const next = { ...draft, outcome: event.target.value as '' | AuditOutcome };
            setNotice(null);
            setDraft(next);
            setApplied(next);
          }}>
            <option value="">全部结果</option>
            <option value="ok">成功 (ok)</option>
            <option value="denied">已拒绝 (denied)</option>
            <option value="error">异常 (error)</option>
          </select>
        </label>
        <label className="audit-filter-field" htmlFor="audit-filter-window">
          时间窗口
          <select id="audit-filter-window" data-audit-window value={draft.window} onChange={event => {
            const next = { ...draft, window: event.target.value as AuditTimeWindow };
            setNotice(null);
            setDraft(next);
            setApplied(next);
          }}>
            <option value="all">全部时间</option>
            <option value="1h">近 1 小时</option>
            <option value="24h">近 24 小时</option>
            <option value="7d">近 7 天</option>
            <option value="30d">近 30 天</option>
          </select>
        </label>
        <div className="audit-filter-actions">
          <button type="submit" className="button primary" data-audit-search-btn disabled={loading}>筛选</button>
          <button type="button" className="button secondary" disabled={loading} onClick={resetFilters}>重置</button>
        </div>
      </form>

      {loading && items.length === 0 ? <StatePanel kind="loading" title="正在读取操作审计流水…" /> : null}
      {!loading && !queryError && totalMatched === 0 && items.length === 0 ? <StatePanel kind="empty" title="暂无匹配的审计记录" detail="可放宽筛选条件，或执行登录/设置等写操作后刷新查看。" /> : null}

      {items.length > 0 ? <div className="table-wrap">
        <table className="data sec-audit-table" data-audit-table>
          <thead>
            <tr>
              <th className="num">序号</th>
              <th className="num">时间</th>
              <th>结果</th>
              <th>动作 · 目标</th>
              <th>方法 · 路径</th>
              <th>脱敏摘要</th>
              <th>来源 IP · 会话哈希</th>
              <th>条目哈希</th>
            </tr>
          </thead>
          <tbody>
            {items.map(row => <tr key={row.seq} data-audit-row={row.seq}>
              <td className="num">#{row.seq}</td>
              <td className="num">{stamp(row.ts)}</td>
              <td>
                <span className={outcomeBadgeClass(row.outcome)}>{outcomeLabel(row.outcome)}</span>
                <br />
                <span className="muted">{row.statusCode}</span>
              </td>
              <td>
                <span className="mono">{row.action}</span>
                <br />
                <span className="muted">{row.target}</span>
              </td>
              <td className="audit-path">{row.method} {row.path}</td>
              <td className="audit-summary">{row.summaryRedacted}</td>
              <td>
                <span className="mono">{row.ip}</span>
                <br />
                <span className="muted mono">{row.sessionIdHash}</span>
              </td>
              <td className="audit-hash" title={`prev: ${row.prevHash}\nentry: ${row.entryHash}`}>
                {shortHash(row.entryHash, 10)}
              </td>
            </tr>)}
          </tbody>
        </table>
      </div> : null}

      <div className="audit-pager">
        <span className="muted">{totalMatched !== null ? `共 ${totalMatched} 条匹配，当前显示 ${items.length} 条。` : ''}仅页面会话可访问（只读令牌 403）。</span>
        {nextBefore !== null ? <button type="button" className="button secondary" disabled={loading || loadingMore} onClick={() => void loadOlder()}>
          {loadingMore ? '加载中…' : '加载更早记录'}
        </button> : null}
      </div>
    </section>
  </div>;
}
