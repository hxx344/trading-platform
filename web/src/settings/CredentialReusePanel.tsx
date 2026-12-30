import './credential-reuse.css';
import { Link2 } from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { stamp } from '../labels.ts';
import { Callout } from '../StateViews.tsx';
import { invalidateOverviewDisplay, useLiveResource } from '../use-live-resource.ts';
import {
  BOUNDARY_LABELS,
  buildCredentialReusePatch,
  canSaveCredentialReuse,
  consumerStatusSummary,
  CREDENTIAL_REUSE_PATH,
  CREDENTIAL_REUSE_REFRESH_MS,
  effectiveChoiceOf,
  hasCredentialReuseChanges,
  PROVIDER_KIND_LABELS,
  requiresTradeKeyConfirmation,
  tradeKeyConfirmDialog,
  type CredentialReuseChoice,
  type CredentialReuseConsumerId,
  type CredentialReuseDraft,
  type CredentialReuseView,
} from './credential-reuse-form.ts';

type Message = { tone: 'ok' | 'err'; text: string } | null;
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const CredentialReusePanel = memo(function CredentialReusePanel({ onExpired }: { onExpired: () => void }) {
  const dialog = useDialogGuard();
  const resource = useLiveResource<CredentialReuseView>(CREDENTIAL_REUSE_PATH, {
    intervalMs: CREDENTIAL_REUSE_REFRESH_MS,
    onExpired,
  });
  const view = resource.data;
  const [draft, setDraft] = useState<CredentialReuseDraft>({});
  const viewRef = useRef(view);
  viewRef.current = view;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [message, setMessage] = useState<Message>(null);
  const saveControllerRef = useRef<AbortController | null>(null);
  useEffect(() => () => { saveControllerRef.current?.abort(); saveControllerRef.current = null; }, []);

  if (!view) {
    if (resource.status === 'error' && resource.error instanceof ApiError && resource.error.status === 404) {
      return null;
    }
    if (resource.status === 'error' || resource.status === 'offline') {
      return (
        <section className="panel" id="settings-credential-reuse" aria-label="跨模块兼容 API 复用" data-credential-reuse-error="">
          <div className="section-head">
            <h2><Link2 size={15} aria-hidden="true" />跨模块兼容 API 复用</h2>
            <span className="small-note">{resource.status === 'offline' ? '连接中断' : '读取失败'}</span>
          </div>
          <div className="execution-live-state cr-stack">
            <Callout tone="error">
              跨模块兼容 API 复用配置暂时无法读取：{resource.error?.message ?? '网络离线或服务未响应'}。
            </Callout>
            <div className="form-actions">
              <button type="button" className="button secondary" data-slot="button" onClick={() => void resource.refresh()}>
                重试读取
              </button>
            </div>
          </div>
        </section>
      );
    }
    return (
      <section className="panel" id="settings-credential-reuse" aria-label="跨模块兼容 API 复用" data-credential-reuse-loading="">
        <div className="section-head">
          <h2><Link2 size={15} aria-hidden="true" />跨模块兼容 API 复用</h2>
          <span className="small-note">读取中…</span>
        </div>
      </section>
    );
  }

  const dirty = hasCredentialReuseChanges(view, draft);
  const canSave = canSaveCredentialReuse(view, draft);
  const pollDegraded = resource.status === 'error' || resource.status === 'offline';
  const availableProviders = view.providers.filter(p => p.available).length;
  const activeConsumers = view.consumers.filter(c => c.active).length;

  const setChoice = (id: CredentialReuseConsumerId, choice: CredentialReuseChoice) => {
    setMessage(null);
    setDraft(prev => {
      const consumer = view.consumers.find(item => item.id === id);
      if (consumer && consumer.selectedChoice === choice) {
        const next = { ...prev };
        delete next[id];
        return next;
      }
      return { ...prev, [id]: choice };
    });
  };

  const save = async () => {
    if (busyRef.current || !canSave) return;
    const needsConfirm = requiresTradeKeyConfirmation(view, draft);
    const initialPatch = buildCredentialReusePatch(view, draft, needsConfirm);
    if (!initialPatch) return;
    busyRef.current = true;
    setBusy(true);
    setMessage(null);
    try {
      let patch = initialPatch;
      if (needsConfirm) {
        const confirmSpec = tradeKeyConfirmDialog(view, draft);
        const ok = await dialog.confirm(
          confirmSpec?.message ?? '启用后，资产账本将在未配置独立只读连接时借用所选交易模块 API 仅发送只读 GET 查询（绝不下单、划转或持久化密钥副本）。是否仍要启用此复用？',
          {
            title: confirmSpec?.title ?? '确认资产账本复用交易 API（仅只读）',
            confirmLabel: confirmSpec?.confirmLabel ?? '确认只读复用',
            tone: 'danger',
          },
        );
        if (!ok || !dialog.isAlive()) return;
        const currentView = viewRef.current;
        if (!currentView || !canSaveCredentialReuse(currentView, draftRef.current)) return;
        const freshPatch = buildCredentialReusePatch(currentView, draftRef.current, true);
        if (!freshPatch) return;
        patch = freshPatch;
      }
      const recoveringAtStart = Boolean(viewRef.current?.configError);
      const controller = new AbortController();
      saveControllerRef.current = controller;
      const updated = await api<CredentialReuseView>(CREDENTIAL_REUSE_PATH, {
        body: patch,
        signal: controller.signal,
        canReplay: () => {
          const latest = viewRef.current;
          return dialog.isAlive()
            && Boolean(latest)
            && Boolean(latest?.configError) === recoveringAtStart
            && canSaveCredentialReuse(latest, draftRef.current);
        },
      });
      if (!dialog.isAlive()) return;
      resource.commit(updated);
      invalidateOverviewDisplay(null, true);
      setDraft({});
      setMessage({ tone: 'ok', text: '已保存跨模块 API 复用配置，资产账本与总览保证金缓存已安排同步更新。' });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      if (dialog.isAlive()) {
        setMessage({ tone: 'err', text: errorText(error) });
        void resource.refresh();
      }
    } finally {
      saveControllerRef.current = null;
      busyRef.current = false;
      if (dialog.isAlive()) setBusy(false);
    }
  };

  const updatedMs = view.updatedAt ? Date.parse(view.updatedAt) : Number.NaN;

  return (
    <section className="panel" id="settings-credential-reuse" aria-label="跨模块兼容 API 复用" data-credential-reuse="">
      <div className="section-head">
        <h2><Link2 size={15} aria-hidden="true" />跨模块兼容 API 复用</h2>
        <span className="small-note">
          可用来源 {availableProviders}/{view.providers.length} · 生效复用 {activeConsumers} 项
          {Number.isFinite(updatedMs) ? ` · 更新于 ${stamp(updatedMs)}` : ''}
        </span>
      </div>

      <div className="execution-live-state cr-stack">
        <p className="muted">
          当某模块未单独配置 API 时，可在此将其按白名单动态互通至已配置的兼容模块（仅保存引用关系，不复制密钥，源模块吊销或删文件即时失效）。策略间交易写密钥严格隔离，不开放跨策略自动互通。
        </p>

        {view.configError ? (
          <Callout tone="error">
            复用配置文件异常，当前已按安全降级暂停复用：{view.configError}。核对下方选项后直接点击「按当前配置恢复保存」即可按当前界面值重写恢复。
          </Callout>
        ) : null}

        {pollDegraded ? (
          <Callout tone="warning">
            最近一次自动刷新失败，下方可能为陈旧快照（{resource.error?.message ?? '连接中断'}）。{' '}
            <button type="button" className="cr-inline-retry" onClick={() => void resource.refresh()}>立即刷新</button>
          </Callout>
        ) : null}

        <div className="cr-provider-grid" data-reuse-providers="">
          {view.providers.map(provider => (
            <article
              key={provider.id}
              className={`cr-provider-card${provider.available ? ' ready' : ''}`}
              data-reuse-provider={provider.id}
            >
              <div className="cr-provider-top">
                <span className="cr-provider-name">{provider.label}</span>
                <span className={`cr-badge ${provider.available ? 'ok' : 'muted'}`}>
                  {provider.available ? '可用' : '未配置'}
                </span>
              </div>
              <div className="cr-provider-meta">
                <span className="cr-badge muted">{PROVIDER_KIND_LABELS[provider.keyKind]}</span>
                {provider.maskedIdentity ? <span className="cr-provider-id">{provider.maskedIdentity}</span> : null}
              </div>
              <p className="cr-provider-note">{provider.scopeNote}</p>
            </article>
          ))}
        </div>

        <form
          className="form-stack"
          data-reuse-form=""
          onSubmit={event => { event.preventDefault(); void save(); }}
        >
          <div className="cr-consumer-list">
            {view.consumers.map(consumer => {
              const currentChoice = effectiveChoiceOf(consumer, draft);
              const status = consumerStatusSummary(consumer);
              const selectId = `reuse-select-${consumer.id.replace(/[^a-z0-9]/gi, '-')}`;
              return (
                <div className="cr-consumer-row" key={consumer.id} data-reuse-consumer={consumer.id}>
                  <div className="cr-consumer-info">
                    <div className="cr-consumer-head">
                      <span className="cr-consumer-title">{consumer.label}</span>
                      <span className={`cr-badge ${status.tone}`}>{status.text}</span>
                      <span className={`cr-badge ${consumer.boundary === 'readonly_over_trade_key' ? 'warn' : 'muted'}`}>
                        {BOUNDARY_LABELS[consumer.boundary]}
                      </span>
                      <a className="cr-consumer-link" href={consumer.moduleHref}>前往页面</a>
                    </div>
                    <p className="cr-consumer-note">{consumer.note}</p>
                    {consumer.ownConfigured ? (
                      <p className="cr-own-hint">当前已配置独立连接，优先使用独立连接；断开独立连接后自动按此处配置回退。</p>
                    ) : null}
                  </div>
                  <div className="cr-consumer-control">
                    <label htmlFor={selectId}>
                      复用来源
                      <select
                        id={selectId}
                        data-reuse-select={consumer.id}
                        value={currentChoice}
                        disabled={busy}
                        onChange={event => setChoice(consumer.id, event.target.value as CredentialReuseChoice)}
                      >
                        {consumer.availableChoices.map(opt => {
                          const suffix = opt.id === 'off'
                            ? ''
                            : opt.available
                              ? (opt.maskedIdentity ? `（可用 · ${opt.maskedIdentity}）` : '（可用）')
                              : '（当前未配置）';
                          return (
                            <option key={opt.id} value={opt.id}>
                              {opt.label}{suffix}
                            </option>
                          );
                        })}
                      </select>
                    </label>
                  </div>
                </div>
              );
            })}
          </div>

          {message?.tone === 'err' ? (
            <p className="message message-error" role="alert" data-reuse-message="">{message.text}</p>
          ) : null}

          <div className="form-actions">
            <button
              type="submit"
              className="button primary"
              data-slot="button"
              data-reuse-save=""
              disabled={busy || !canSave}
            >
              {busy ? '保存中…' : view.configError && !dirty ? '按当前配置恢复保存' : '保存复用配置'}
            </button>
            {dirty ? (
              <button
                type="button"
                className="button secondary"
                data-slot="button"
                data-reuse-reset=""
                disabled={busy}
                onClick={() => { setDraft({}); setMessage(null); }}
              >
                撤销修改
              </button>
            ) : null}
            {message?.tone === 'ok' ? (
              <span className="mint" role="status" data-reuse-message="">{message.text}</span>
            ) : null}
          </div>
        </form>

        <details className="cr-static-details">
          <summary>系统内置共享链路与安全隔离边界（只读说明）</summary>
          <div className="cr-static-list">
            {view.staticLinks.map(link => (
              <div key={link.id} className="cr-static-item">
                <div className="cr-static-head">
                  <span>{link.label}</span>
                  <span className={`cr-badge ${link.kind === 'isolated' ? 'warn' : 'info'}`}>
                    {link.kind === 'isolated' ? '严格隔离' : '内置共享'}
                  </span>
                </div>
                <span className="cr-static-modules">涉及模块：{link.modules.join(' · ')}</span>
                <p className="cr-static-desc">{link.description}</p>
              </div>
            ))}
          </div>
        </details>
      </div>
    </section>
  );
});
