import { ArrowDown, ArrowUp, Plus, RefreshCw, RotateCcw, SlidersHorizontal, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  MAX_CUSTOM_TICKER_SYMBOLS,
  TICKER_TAPE_CONFIG_PATH,
  parseTickerTapeConfigView,
  type TickerTapeConfigView,
} from '../../src/ticker-tape.ts';
import { ApiError, api } from './api.ts';
import { Callout, StatePanel } from './StateViews.tsx';
import {
  SECTION_META,
  SPEED_OPTIONS,
  addDraftSymbol,
  buildSavePayload,
  draftFromConfig,
  filterAvailableSymbols,
  isDraftDirty,
  moveDraftSymbol,
  removeDraftSymbol,
  toggleDraftSection,
  type TickerTapeDraft,
} from './ticker-tape-form.ts';
import './ticker-tape-settings.css';

export interface TickerTapeSettingsDialogProps {
  onClose: () => void;
  onSaved: () => void;
  onExpired: () => void;
}

function tryParseConflictView(body: unknown): TickerTapeConfigView | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const current = (body as { current?: unknown }).current;
  if (current === undefined) return null;
  try {
    return parseTickerTapeConfigView(current);
  } catch {
    return null;
  }
}

/** 按需懒加载的底栏行情设置弹窗：仅在用户点击底栏设置按钮时加载 JS/CSS 并请求配置。 */
export default function TickerTapeSettingsDialog({
  onClose,
  onSaved,
  onExpired,
}: TickerTapeSettingsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const loadAbortRef = useRef<AbortController | null>(null);
  const requestGenRef = useRef(0);
  const draftRef = useRef<TickerTapeDraft | null>(null);
  const serverRef = useRef<TickerTapeConfigView | null>(null);

  const [view, setView] = useState<TickerTapeConfigView | null>(null);
  const [draft, setDraft] = useState<TickerTapeDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflictView, setConflictView] = useState<TickerTapeConfigView | null>(null);
  const [symbolQuery, setSymbolQuery] = useState('');
  const [symbolError, setSymbolError] = useState<string | null>(null);

  draftRef.current = draft;
  serverRef.current = view;

  const requestClose = useCallback(() => {
    if (savingRef.current) return;
    onClose();
  }, [onClose]);

  const fetchConfig = useCallback(async (isRefresh: boolean) => {
    if (isRefresh && savingRef.current) return;
    loadAbortRef.current?.abort();
    const ctrl = new AbortController();
    loadAbortRef.current = ctrl;
    const gen = ++requestGenRef.current;
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setLoadError(null);
    setUnsupported(false);
    try {
      const raw = await api<unknown>(TICKER_TAPE_CONFIG_PATH, { signal: ctrl.signal, timeoutMs: 10_000 });
      if (!mountedRef.current || ctrl.signal.aborted || gen !== requestGenRef.current || savingRef.current) return;
      const parsed = parseTickerTapeConfigView(raw);
      const prevServer = serverRef.current;
      const prevDraft = draftRef.current;
      const dirty = Boolean(prevServer && prevDraft && isDraftDirty(prevDraft, prevServer.config));
      if (!isRefresh || !prevDraft || !dirty) {
        setView(parsed);
        setDraft(draftFromConfig(parsed.config));
        setConflictView(null);
      } else if (prevServer && parsed.config.revision !== prevServer.config.revision) {
        // L089：用户已有未保存草稿且远端版本已更新，保留草稿并提示可手动载入最新配置。
        setConflictView(parsed);
      } else {
        setView(prev => (prev ? {
          ...prev,
          sectionsAvailable: parsed.sectionsAvailable,
          detectedPositions: parsed.detectedPositions,
          availableSymbols: parsed.availableSymbols,
          storageError: parsed.storageError,
        } : parsed));
      }
    } catch (error) {
      if (!mountedRef.current || ctrl.signal.aborted || gen !== requestGenRef.current || savingRef.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        onClose();
        return;
      }
      if (error instanceof ApiError && error.status === 404) {
        setUnsupported(true);
        setLoadError('当前服务版本暂不支持底栏行情设置');
        return;
      }
      setLoadError(error instanceof Error ? error.message : '读取底栏行情设置失败');
    } finally {
      if (mountedRef.current && loadAbortRef.current === ctrl && gen === requestGenRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [onClose, onExpired]);

  useEffect(() => {
    mountedRef.current = true;
    const node = dialogRef.current;
    if (node && !node.open) {
      try { node.showModal(); } catch { /* already open */ }
      closeBtnRef.current?.focus();
    }
    void fetchConfig(false);
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
      if (node?.open) node.close();
    };
  }, [fetchConfig]);

  const dirty = useMemo(
    () => Boolean(view && draft && isDraftDirty(draft, view.config)),
    [view, draft],
  );

  const filteredCandidates = useMemo(
    () => (view && draft ? filterAvailableSymbols(view.availableSymbols, symbolQuery, draft.symbols, 24) : []),
    [view, draft, symbolQuery],
  );

  const handleAddSymbol = useCallback((raw: string) => {
    const current = draftRef.current;
    if (!current) return;
    const next = addDraftSymbol(current, raw);
    setSymbolError(next.error);
    if (!next.error) {
      setDraft(next.draft);
      setSymbolQuery('');
    }
  }, []);

  const handleSymbolFormSubmit = useCallback((event: FormEvent) => {
    event.preventDefault();
    if (!symbolQuery.trim()) return;
    handleAddSymbol(symbolQuery);
  }, [handleAddSymbol, symbolQuery]);

  const handleResetDefaultSymbols = useCallback(() => {
    if (!view) return;
    setDraft(prev => (prev ? { ...prev, symbols: [...view.defaults.symbols] } : prev));
    setSymbolError(null);
    setSaveError(null);
  }, [view]);

  const handleLoadConflictLatest = useCallback(() => {
    if (!conflictView) return;
    setView(conflictView);
    setDraft(draftFromConfig(conflictView.config));
    setConflictView(null);
    setSaveError(null);
    setSymbolError(null);
  }, [conflictView]);

  const handleSave = useCallback(async () => {
    if (!view || !draft || savingRef.current) return;
    // L089：保存前中止在途刷新 GET 并递增代次，杜绝迟到 GET 覆写 409 冲突视图或污染错误提示。
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    requestGenRef.current += 1;
    setRefreshing(false);
    setLoadError(null);
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    setConflictView(null);
    try {
      const payload = buildSavePayload(draft, view.config.revision);
      const raw = await api<unknown>(TICKER_TAPE_CONFIG_PATH, {
        method: 'PUT',
        body: payload,
        timeoutMs: 10_000,
      });
      if (!mountedRef.current) return;
      const saved = parseTickerTapeConfigView(raw);
      setView(saved);
      setDraft(draftFromConfig(saved.config));
      onSaved();
      onClose();
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        onClose();
        return;
      }
      if (error instanceof ApiError && error.status === 409) {
        const latest = tryParseConflictView(error.body);
        if (latest) {
          setConflictView(latest);
        } else {
          setSaveError(error.message || '底栏设置已被其他窗口修改，请刷新后再试');
        }
        return;
      }
      setSaveError(error instanceof Error ? error.message : '保存底栏设置失败');
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }, [draft, onClose, onExpired, onSaved, view]);

  const anySectionEnabled = draft ? Object.values(draft.sections).some(Boolean) : true;

  return (
    <dialog
      ref={dialogRef}
      className="tp-dialog ticker-settings-dialog"
      aria-labelledby="ticker-settings-title"
      data-ticker-settings-dialog=""
      onCancel={event => {
        event.preventDefault();
        requestClose();
      }}
      onClick={event => {
        if (event.target === dialogRef.current) requestClose();
      }}
    >
      <div className="tp-dialog-card">
        <header className="tp-dialog-head">
          <div className="tp-dialog-title">
            <SlidersHorizontal size={17} aria-hidden="true" />
            <h2 id="ticker-settings-title">底栏行情设置</h2>
          </div>
          <div className="ticker-settings-head-actions">
            {!loading && !unsupported ? (
              <button
                type="button"
                className="icon-button"
                aria-label="刷新持仓与候选品种"
                title="刷新持仓识别与可用行情列表"
                disabled={refreshing || saving}
                onClick={() => void fetchConfig(true)}
              >
                <RefreshCw size={15} className={refreshing ? 'spin' : undefined} aria-hidden="true" />
              </button>
            ) : null}
            <button
              ref={closeBtnRef}
              type="button"
              className="icon-button"
              aria-label="关闭底栏行情设置"
              disabled={saving}
              onClick={requestClose}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="tp-dialog-body ticker-settings-body">
          {loading ? (
            <StatePanel kind="loading" title="正在读取底栏设置…" />
          ) : loadError && !view ? (
            <StatePanel kind="error" title={unsupported ? '暂不支持底栏设置' : '无法读取底栏设置'} detail={loadError}>
              {!unsupported ? (
                <button type="button" className="button secondary" onClick={() => void fetchConfig(false)}>重试</button>
              ) : null}
            </StatePanel>
          ) : view && draft ? (
            <div className="ticker-settings-stack">
              {view.storageError ? (
                <Callout tone="warning">{view.storageError}</Callout>
              ) : null}
              {loadError ? (
                <Callout tone="error">{loadError}</Callout>
              ) : null}
              {conflictView ? (
                <Callout
                  tone="warning"
                  action={{ label: '载入最新配置', onClick: handleLoadConflictLatest }}
                >
                  底栏设置已在其他窗口更新（版本 #{conflictView.config.revision}），当前已保留你的未保存草稿。
                </Callout>
              ) : null}
              {saveError ? (
                <Callout tone="error">{saveError}</Callout>
              ) : null}
              {!anySectionEnabled ? (
                <Callout tone="info">所有行情板块均已关闭；保存后底栏将保留设置入口，随时可重新开启。</Callout>
              ) : null}

              {/* 1. 自动导入持仓 */}
              <section className="ticker-settings-section" aria-labelledby="ts-pos-heading">
                <div className="ticker-settings-section-head">
                  <h3 id="ts-pos-heading">自动导入持仓品种</h3>
                  <span className="ticker-settings-hint">仅展示公开行情，不暴露仓位金额与账户</span>
                </div>
                <div className="ticker-toggle-list">
                  <label className="ticker-toggle-row">
                    <input
                      type="checkbox"
                      checked={draft.autoImportPositions}
                      disabled={saving}
                      onChange={event => setDraft(prev => (prev ? { ...prev, autoImportPositions: event.target.checked } : prev))}
                    />
                    <span className="ticker-toggle-copy">
                      <strong>自动导入当前持仓品种</strong>
                      <small>自动从资产中心及已启用的实盘策略持仓提取标的；板块总开关优先</small>
                    </span>
                  </label>
                  <div className="ticker-sub-toggles">
                    <label className="ticker-inline-check">
                      <input
                        type="checkbox"
                        checked={draft.pinPositionsFirst}
                        disabled={saving || !draft.autoImportPositions}
                        onChange={event => setDraft(prev => (prev ? { ...prev, pinPositionsFirst: event.target.checked } : prev))}
                      />
                      <span>持仓品种置顶</span>
                    </label>
                    <label className="ticker-inline-check">
                      <input
                        type="checkbox"
                        checked={draft.markPositions}
                        disabled={saving || !draft.autoImportPositions}
                        onChange={event => setDraft(prev => (prev ? { ...prev, markPositions: event.target.checked } : prev))}
                      />
                      <span>标注「持」徽章</span>
                    </label>
                  </div>
                </div>
                <div className="ticker-detected-box" data-ticker-detected="">
                  {view.detectedPositions.symbols.length > 0 ? (
                    <>
                      <span className="ticker-detected-label">
                        已识别可展示持仓（{view.detectedPositions.symbols.length}）：
                      </span>
                      <div className="ticker-chip-list">
                        {view.detectedPositions.symbols.map(sym => (
                          <span key={sym} className="ticker-chip ticker-chip-held">{sym}</span>
                        ))}
                      </div>
                    </>
                  ) : view.detectedPositions.sourcesReady ? (
                    <span className="ticker-detected-empty">当前实盘账户暂无可匹配行情的持仓品种</span>
                  ) : (
                    <span className="ticker-detected-empty">持仓缓存尚未就绪（打开资产页或等待后台同步后自动识别）</span>
                  )}
                  {view.detectedPositions.unmappedCount > 0 ? (
                    <span className="ticker-detected-note">
                      另有 {view.detectedPositions.unmappedCount} 个持仓标的暂无公开行情源，已自动跳过
                    </span>
                  ) : null}
                </div>
              </section>

              {/* 2. 板块显示开关 */}
              <section className="ticker-settings-section" aria-labelledby="ts-sec-heading">
                <div className="ticker-settings-section-head">
                  <h3 id="ts-sec-heading">显示板块</h3>
                  <span className="ticker-settings-hint">关闭后不再滚动该板块（含对应持仓）</span>
                </div>
                <div className="ticker-section-grid">
                  {SECTION_META.map(sec => {
                    const available = view.sectionsAvailable[sec.id];
                    return (
                      <label key={sec.id} className={`ticker-section-card${draft.sections[sec.id] ? ' is-on' : ''}`}>
                        <input
                          type="checkbox"
                          checked={draft.sections[sec.id]}
                          disabled={saving}
                          onChange={() => setDraft(prev => (prev ? toggleDraftSection(prev, sec.id) : prev))}
                        />
                        <span className="ticker-section-meta">
                          <span className="ticker-section-name">
                            {sec.label}
                            {!available ? <em className="ticker-muted-badge">未启用</em> : null}
                          </span>
                          <small>{sec.hint}</small>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </section>

              {/* 3. 自选永续/股票品种 */}
              <section className="ticker-settings-section" aria-labelledby="ts-sym-heading">
                <div className="ticker-settings-section-head">
                  <h3 id="ts-sym-heading">
                    自选品种（{draft.symbols.length}/{MAX_CUSTOM_TICKER_SYMBOLS}）
                  </h3>
                  <button
                    type="button"
                    className="ticker-link-btn"
                    disabled={saving}
                    onClick={handleResetDefaultSymbols}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    恢复默认品种
                  </button>
                </div>

                {draft.symbols.length > 0 ? (
                  <ul className="ticker-selected-list" aria-label="已选自选品种">
                    {draft.symbols.map((sym, index) => (
                      <li key={sym} className="ticker-selected-item" data-selected-symbol={sym}>
                        <span className="ticker-selected-name">{sym}</span>
                        <span className="ticker-selected-ops">
                          <button
                            type="button"
                            className="ticker-mini-btn"
                            aria-label={`上移 ${sym}`}
                            title="上移"
                            disabled={saving || index === 0}
                            onClick={() => setDraft(prev => (prev ? moveDraftSymbol(prev, index, -1) : prev))}
                          >
                            <ArrowUp size={12} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="ticker-mini-btn"
                            aria-label={`下移 ${sym}`}
                            title="下移"
                            disabled={saving || index === draft.symbols.length - 1}
                            onClick={() => setDraft(prev => (prev ? moveDraftSymbol(prev, index, 1) : prev))}
                          >
                            <ArrowDown size={12} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="ticker-mini-btn danger"
                            aria-label={`移除 ${sym}`}
                            title="移除"
                            disabled={saving}
                            onClick={() => {
                              setSymbolError(null);
                              setDraft(prev => (prev ? removeDraftSymbol(prev, sym) : prev));
                            }}
                          >
                            <X size={12} aria-hidden="true" />
                          </button>
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="ticker-detected-empty">当前未配置固定自选品种；可从下方搜索添加，或仅依赖自动导入持仓。</p>
                )}

                <form className="ticker-add-row" onSubmit={handleSymbolFormSubmit}>
                  <input
                    type="text"
                    className="ticker-symbol-input"
                    value={symbolQuery}
                    placeholder="搜索实时品种或输入代码（如 NVDA、ARB）回车添加"
                    aria-label="搜索或输入品种代码"
                    disabled={saving || !draft.sections.perpetual}
                    onChange={event => {
                      setSymbolQuery(event.target.value);
                      if (symbolError) setSymbolError(null);
                    }}
                  />
                  <button
                    type="submit"
                    className="button secondary ticker-add-btn"
                    disabled={saving || !draft.sections.perpetual || !symbolQuery.trim()}
                  >
                    <Plus size={14} aria-hidden="true" />
                    添加
                  </button>
                </form>
                {symbolError ? <p className="ticker-field-error" role="alert">{symbolError}</p> : null}

                {filteredCandidates.length > 0 ? (
                  <div className="ticker-candidates" aria-label="候选实时品种">
                    {filteredCandidates.map(item => (
                      <button
                        key={item.symbol}
                        type="button"
                        className="ticker-candidate-btn"
                        disabled={saving || !draft.sections.perpetual || draft.symbols.length >= MAX_CUSTOM_TICKER_SYMBOLS}
                        onClick={() => handleAddSymbol(item.symbol)}
                        title={`添加 ${item.symbol}（${item.venueCount} 个实时行情源）`}
                      >
                        <Plus size={11} aria-hidden="true" />
                        <span>{item.symbol}</span>
                        {item.category === 'equity' ? <em className="ticker-kind-tag">股</em> : null}
                      </button>
                    ))}
                  </div>
                ) : null}
              </section>

              {/* 4. 滚动速度 */}
              <section className="ticker-settings-section" aria-labelledby="ts-speed-heading">
                <div className="ticker-settings-section-head">
                  <h3 id="ts-speed-heading">滚动速度</h3>
                  <span className="ticker-settings-hint">系统开启「减弱动态」时自动降级为手动横向滚动</span>
                </div>
                <div className="ticker-speed-group" role="group" aria-label="选择滚动速度">
                  {SPEED_OPTIONS.map(opt => (
                    <button
                      key={opt.value}
                      type="button"
                      className="ticker-speed-btn"
                      aria-pressed={draft.speed === opt.value}
                      disabled={saving}
                      onClick={() => setDraft(prev => (prev ? { ...prev, speed: opt.value } : prev))}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </section>
            </div>
          ) : null}
        </div>

        <footer className="tp-dialog-foot ticker-settings-foot">
          <span className="ticker-foot-status">
            {dirty ? '有未保存的更改' : (view ? '设置已同步至服务端' : '')}
          </span>
          <div className="ticker-foot-buttons">
            <button type="button" className="button secondary" disabled={saving} onClick={requestClose}>
              取消
            </button>
            <button
              type="button"
              className="button primary"
              disabled={saving || loading || !view || !draft || !dirty || Boolean(conflictView)}
              onClick={() => void handleSave()}
            >
              {saving ? '保存中…' : '保存设置'}
            </button>
          </div>
        </footer>
      </div>
    </dialog>
  );
}
