// Bitget 主号 + 对手所切换（Binance 单号 / OKX 单号或多号池）账户管理面板。
// 展示打码 UID / API Key、甜点档硬帽进度条、L205 外部存量仓位提示、启停/轮换/移除与单号只减/修复/L233 交接出口。
import { useState } from 'react';
import { KeyRound, ShieldAlert, Trash2, Wrench } from 'lucide-react';
import { Callout } from '../StateViews.tsx';
import {
  capBarTone,
  DEFAULT_SWEET_SPOT_CAPS,
  externalPositionsForVenue,
  formatCapUsagePct,
  formatShares,
  formatUsdAbs,
  MAX_OKX_POOL_DEDICATED_ACCOUNTS,
  POOL_FAULT_POLICY_LABELS,
  type BitgetKoruOkxAccountRow,
  type BitgetKoruStateView,
  type CounterVenue,
  type PoolFaultPolicy,
} from './bitget-koru-form.ts';
import type { BitgetKoruVm } from './use-bitget-koru.ts';

function statusToneClass(status: string | undefined): string {
  if (status === 'ready' || status === 'ok') return 'exdiv-pill ok';
  if (status === 'attention' || status === 'revoked' || status === 'error') return 'exdiv-pill danger';
  return 'exdiv-pill muted-pill';
}

function statusLabel(status: string | undefined, configured: boolean): string {
  if (!configured) return '未配置';
  if (status === 'ready' || status === 'ok') return '就绪';
  if (status === 'attention') return '待人工核对';
  if (status === 'revoked') return '凭据失效';
  if (status === 'disabled') return '已停用';
  if (status === 'error') return '异常';
  return '已配置';
}

export function BitgetKoruAccountsPanel({
  state,
  vm,
}: {
  state: BitgetKoruStateView;
  vm: BitgetKoruVm;
}) {
  const { accounts, config, risk, tokenHolderUid } = state;
  const activeVenue: CounterVenue = vm.configDraft?.counterVenue ?? config.counterVenue ?? 'binance';
  const faultPolicy: PoolFaultPolicy = vm.configDraft?.poolFaultPolicy ?? config.poolFaultPolicy ?? 'pause_all';

  const bgExt = externalPositionsForVenue(risk, 'bitget');
  const bnExt = externalPositionsForVenue(risk, 'binance');
  const okxExt = externalPositionsForVenue(risk, 'okx');

  const [editingOkxId, setEditingOkxId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editEnabled, setEditEnabled] = useState(true);
  const [editMaxKoruShares, setEditMaxKoruShares] = useState('');
  const [editMaxHynixUsd, setEditMaxHynixUsd] = useState('');
  const [rotatingOkxId, setRotatingOkxId] = useState<string | null>(null);

  const openEdit = (row: BitgetKoruOkxAccountRow) => {
    setRotatingOkxId(null);
    setEditingOkxId(row.accountId);
    setEditLabel(row.label);
    setEditEnabled(row.enabled);
    setEditMaxKoruShares(row.maxKoruShares ? String(row.maxKoruShares) : '');
    setEditMaxHynixUsd(row.maxHynixUsd ? String(row.maxHynixUsd) : '');
  };

  const openRotate = (row: BitgetKoruOkxAccountRow) => {
    setEditingOkxId(null);
    vm.clearOkxRotateSecrets();
    setRotatingOkxId(row.accountId);
  };

  const bgAcc = accounts.bitget;
  const bnAcc = accounts.binance;
  const okxList = accounts.okx ?? [];

  const bgCapUsed = Math.max(bgAcc?.koruNotionalUsd ?? 0, bgAcc?.skhynixNotionalUsd ?? 0, bgAcc?.skhyNotionalUsd ?? 0);
  const bgCapLimit = bgAcc?.capLimitUsd ?? config.caps?.bitgetPerContractUsd ?? DEFAULT_SWEET_SPOT_CAPS.bitgetPerContractUsd;
  const bnCapUsed = Math.max(bnAcc?.koruNotionalUsd ?? 0, bnAcc?.skhynixNotionalUsd ?? 0, bnAcc?.skhyNotionalUsd ?? 0);
  const bnCapLimit = bnAcc?.capLimitUsd ?? config.caps?.binanceKoruUsd ?? DEFAULT_SWEET_SPOT_CAPS.binanceKoruUsd;

  return (
    <section className="panel" data-testid="bg-accounts-panel">
      <div className="panel-heading">
        <div className="exdiv-bg-panel-head">
          <div>
            <h2>账户与凭据池管理</h2>
            <p className="muted">
              凭据仅落盘 0600 隔离文件并在签名前复核 L207 身份；资产账本只读 Key 严禁接入。所有密钥提交、取消或切页即内存清零。
            </p>
          </div>
          <div className="exdiv-bg-venue-toggle" role="group" aria-label="切换对手所">
            <button
              type="button"
              className={`exdiv-bg-venue-btn${activeVenue === 'binance' ? ' active' : ''}`}
              disabled={vm.busy}
              onClick={() => void vm.onSwitchCounterVenue('binance')}
              data-testid="bg-switch-binance"
            >
              对手所：Binance 单号
            </button>
            <button
              type="button"
              className={`exdiv-bg-venue-btn${activeVenue === 'okx' ? ' active' : ''}`}
              disabled={vm.busy}
              onClick={() => void vm.onSwitchCounterVenue('okx')}
              data-testid="bg-switch-okx"
            >
              对手所：OKX 池（{okxList.length}/{MAX_OKX_POOL_DEDICATED_ACCOUNTS}）
            </button>
          </div>
        </div>
      </div>

      <div className="exdiv-card-body">
        <div className="exdiv-bg-account-cards">
          {/* Bitget 主账户 */}
          <div
            className={`exdiv-bg-account-card is-active${bgAcc?.status === 'attention' ? ' is-attention' : ''}`}
            data-testid="bg-account-bitget"
          >
            <div className="exdiv-bg-panel-head">
              <strong>Bitget 主账户（仅允许多 KORU + 空海力士）</strong>
              <span className={statusToneClass(bgAcc?.status)}>
                {statusLabel(bgAcc?.status, Boolean(bgAcc?.configured))}
              </span>
            </div>
            <div className="exdiv-mono-sub">
              标签：{bgAcc?.label ?? '未命名'} · UID：{bgAcc?.uidMasked ?? '—'} · Key：{bgAcc?.apiKeyMasked ?? '—'} · 模式：{bgAcc?.posMode ?? 'one_way'} / {bgAcc?.marginMode ?? 'crossed'}
            </div>
            <div className="exdiv-summary-strip">
              <span>权益：{formatUsdAbs(bgAcc?.equityUsd)}</span>
              <span>可用：{formatUsdAbs(bgAcc?.availUsd)}</span>
              <span>IM：{formatUsdAbs(bgAcc?.imUsd)}</span>
              <span>MM：{formatUsdAbs(bgAcc?.mmUsd)}</span>
            </div>
            <div>
              <div className="exdiv-bg-kpi-label">
                Bitget 单合约甜点档占用：{formatUsdAbs(bgCapUsed)} / {formatUsdAbs(bgCapLimit)}（{formatCapUsagePct(bgCapUsed, bgCapLimit).toFixed(1)}%）
              </div>
              <progress
                className={`exdiv-bg-cap-bar ${capBarTone(bgCapUsed, bgCapLimit)}`}
                max={100}
                value={formatCapUsagePct(bgCapUsed, bgCapLimit)}
                aria-label="Bitget 甜点档硬帽占用"
              />
            </div>
            {bgExt.length > 0 ? (
              <div className="exdiv-bg-l205-box" data-testid="bg-l205-bitget">
                <ShieldAlert size={13} aria-hidden="true" /> L205 外部存量仓位：检测到 {bgExt.length} 笔（计入档位但不误平）：
                {bgExt.map(p => `${p.symbol} ${p.side ?? ''} ${formatShares(p.externalShares)} 股`).join('；')}
              </div>
            ) : (
              <div className="exdiv-bg-l205-box is-owned">本模块归属清晰：未检测到 Bitget 外部存量仓位。</div>
            )}
            <details>
              <summary className="muted"><KeyRound size={13} aria-hidden="true" /> 配置 / 轮换 Bitget 主账户凭据</summary>
              <div className="exdiv-stack">
                <div className="exdiv-grid">
                  <label className="exdiv-field">
                    <span>标签</span>
                    <input value={vm.bitgetLabel} onChange={e => vm.setBitgetLabel(e.target.value)} autoComplete="off" />
                  </label>
                  <label className="exdiv-field">
                    <span>API Key</span>
                    <input value={vm.bitgetApiKey} onChange={e => vm.setBitgetApiKey(e.target.value)} autoComplete="off" />
                  </label>
                  <label className="exdiv-field">
                    <span>API Secret</span>
                    <input type="password" value={vm.bitgetApiSecret} onChange={e => vm.setBitgetApiSecret(e.target.value)} autoComplete="new-password" />
                  </label>
                  <label className="exdiv-field">
                    <span>Passphrase</span>
                    <input type="password" value={vm.bitgetPassphrase} onChange={e => vm.setBitgetPassphrase(e.target.value)} autoComplete="new-password" />
                  </label>
                </div>
                <div className="exdiv-form-actions">
                  <button type="button" className="button primary exdiv-btn-sm" disabled={vm.busy || vm.pollBlocked} onClick={() => void vm.onSaveBitgetAccount()}>
                    核验并保存 Bitget 凭据
                  </button>
                  <button type="button" className="button secondary exdiv-btn-sm" onClick={vm.clearBitgetSecrets}>
                    清空输入
                  </button>
                </div>
              </div>
            </details>
          </div>

          {/* Binance 对手单号 */}
          <div
            className={`exdiv-bg-account-card${activeVenue === 'binance' ? ' is-active' : ''}${bnAcc?.status === 'attention' ? ' is-attention' : ''}`}
            data-testid="bg-account-binance"
          >
            <div className="exdiv-bg-panel-head">
              <strong>Binance 对手单号{activeVenue === 'binance' ? '（当前启用）' : ''}</strong>
              <span className={statusToneClass(bnAcc?.status)}>
                {statusLabel(bnAcc?.status, Boolean(bnAcc?.configured))}
              </span>
            </div>
            <div className="exdiv-mono-sub">
              标签：{bnAcc?.label ?? '未命名'} · UID：{bnAcc?.uidMasked ?? '—'} · Key：{bnAcc?.apiKeyMasked ?? '—'} · 模式：{bnAcc?.accountMode ?? 'standard'}
            </div>
            <div className="exdiv-summary-strip">
              <span>权益：{formatUsdAbs(bnAcc?.equityUsd)}</span>
              <span>可用：{formatUsdAbs(bnAcc?.availUsd)}</span>
              <span>IM：{formatUsdAbs(bnAcc?.imUsd)}</span>
              <span>MM：{formatUsdAbs(bnAcc?.mmUsd)}</span>
            </div>
            <div>
              <div className="exdiv-bg-kpi-label">
                Binance 单合约甜点档占用：{formatUsdAbs(bnCapUsed)} / {formatUsdAbs(bnCapLimit)}（{formatCapUsagePct(bnCapUsed, bnCapLimit).toFixed(1)}%）
              </div>
              <progress
                className={`exdiv-bg-cap-bar ${capBarTone(bnCapUsed, bnCapLimit)}`}
                max={100}
                value={formatCapUsagePct(bnCapUsed, bnCapLimit)}
                aria-label="Binance 甜点档硬帽占用"
              />
            </div>
            {bnExt.length > 0 ? (
              <div className="exdiv-bg-l205-box" data-testid="bg-l205-binance">
                <ShieldAlert size={13} aria-hidden="true" /> L205 外部存量仓位（如 CrossEx BN KORU 空单，计入档位但不误平）：
                {bnExt.map(p => `${p.symbol} ${p.side ?? ''} 外部 ${formatShares(p.externalShares)} 股 / 本模块 ${formatShares(p.moduleOwnedShares)} 股`).join('；')}
              </div>
            ) : (
              <div className="exdiv-bg-l205-box is-owned">本模块归属清晰：未检测到 Binance 外部存量仓位。</div>
            )}
            <details>
              <summary className="muted"><KeyRound size={13} aria-hidden="true" /> 配置 / 轮换 Binance 对手账户凭据</summary>
              <div className="exdiv-stack">
                <div className="exdiv-grid">
                  <label className="exdiv-field">
                    <span>标签</span>
                    <input value={vm.binanceLabel} onChange={e => vm.setBinanceLabel(e.target.value)} autoComplete="off" />
                  </label>
                  <label className="exdiv-field">
                    <span>账户模式</span>
                    <select value={vm.binanceAccountMode} onChange={e => vm.setBinanceAccountMode(e.target.value as 'standard' | 'portfolio-margin')}>
                      <option value="standard">标准 U 本位（standard）</option>
                      <option value="portfolio-margin">统一账户（portfolio-margin）</option>
                    </select>
                  </label>
                  <label className="exdiv-field">
                    <span>API Key</span>
                    <input value={vm.binanceApiKey} onChange={e => vm.setBinanceApiKey(e.target.value)} autoComplete="off" />
                  </label>
                  <label className="exdiv-field">
                    <span>API Secret</span>
                    <input type="password" value={vm.binanceApiSecret} onChange={e => vm.setBinanceApiSecret(e.target.value)} autoComplete="new-password" />
                  </label>
                </div>
                <div className="exdiv-form-actions">
                  <button type="button" className="button primary exdiv-btn-sm" disabled={vm.busy || vm.pollBlocked} onClick={() => void vm.onSaveBinanceAccount()}>
                    核验并保存 Binance 凭据
                  </button>
                  <button type="button" className="button secondary exdiv-btn-sm" onClick={vm.clearBinanceSecrets}>
                    清空输入
                  </button>
                </div>
              </div>
            </details>
          </div>
        </div>

        {/* OKX 单号 / 多号池管理区 */}
        <div className="exdiv-bg-subbox" data-testid="bg-okx-pool-section">
          <div className="exdiv-bg-panel-head">
            <div>
              <h3>OKX 对手所账户池{activeVenue === 'okx' ? '（当前启用）' : '（切换至 OKX 后生效）'}</h3>
              <p className="muted">
                支持单号或最多 {MAX_OKX_POOL_DEDICATED_ACCOUNTS} 个专户 + 平台复用（native/oil），按真实 UID 严格去重，全局单令牌轮转串行执行。
              </p>
            </div>
            <div className="exdiv-bg-mini-actions">
              <span className="exdiv-bg-token-badge">
                当前持令牌：{tokenHolderUid ?? '空闲'}
              </span>
              <select
                aria-label="OKX 池故障隔离策略"
                value={faultPolicy}
                disabled={vm.busy}
                onChange={e => void vm.onSwitchPoolFaultPolicy(e.target.value as PoolFaultPolicy)}
              >
                <option value="pause_all">{POOL_FAULT_POLICY_LABELS.pause_all}</option>
                <option value="isolate_faulty">{POOL_FAULT_POLICY_LABELS.isolate_faulty}</option>
              </select>
            </div>
          </div>

          {okxExt.length > 0 ? (
            <Callout tone="warning">
              L205 外部存量仓位：OKX 检测到 {okxExt.length} 笔非本模块仓位（计入档位与保证金，绝不认领或误平）：
              {okxExt.map(p => `${p.uidMasked ?? p.accountId ?? ''} ${p.symbol} 外部 ${formatShares(p.externalShares)} 股`).join('；')}
            </Callout>
          ) : null}

          {okxList.length === 0 ? (
            <p className="muted">暂无 OKX 池账户。如需使用 OKX 作为对手所，请在下方录入专户或接入平台 native/oil 账户。</p>
          ) : (
            <div className="exdiv-table-wrap">
              <table className="data exdiv-table exdiv-bg-pool-table" data-testid="bg-okx-pool-table">
                <thead>
                  <tr>
                    <th>标签 / 来源</th>
                    <th>打码 UID / API Key</th>
                    <th>状态</th>
                    <th className="exdiv-bg-num">KORU 股数 / 甜点硬帽</th>
                    <th className="exdiv-bg-num">权益 / IM / MM</th>
                    <th>L205 归属提示</th>
                    <th>单号操作与交接出口</th>
                  </tr>
                </thead>
                <tbody>
                  {okxList.map(row => {
                    const isHolder = Boolean(row.isTokenHolder || (tokenHolderUid && row.uidMasked === tokenHolderUid));
                    const isAttn = row.status === 'attention' || row.positionStatus === 'attention' || Boolean(row.hasUncertainOrder);
                    const capShares = row.maxKoruShares ?? row.capLimitShares ?? config.caps?.okxKoruMaxShares ?? DEFAULT_SWEET_SPOT_CAPS.okxKoruMaxShares;
                    const usedShares = row.capUsedShares ?? Math.abs(row.koruShares ?? 0);
                    return (
                      <tr
                        key={row.accountId}
                        className={isAttn ? 'is-attention-row' : isHolder ? 'is-token-holder' : !row.enabled ? 'is-row-muted' : undefined}
                      >
                        <td>
                          <strong>{row.label}</strong>
                          <div className="muted">
                            {row.kind ?? 'dedicated'} {isHolder ? <span className="exdiv-bg-token-badge">持令牌</span> : null}
                          </div>
                        </td>
                        <td className="exdiv-mono-sub">
                          <div>UID：{row.uidMasked ?? '—'}</div>
                          <div>Key：{row.apiKeyMasked ?? '—'}</div>
                        </td>
                        <td>
                          <span className={statusToneClass(row.enabled ? row.status : 'disabled')}>
                            {row.enabled ? statusLabel(row.status, true) : '已停用'}
                          </span>
                          {row.lastError ? <div className="exdiv-unverified-note">{row.lastError}</div> : null}
                        </td>
                        <td className="exdiv-bg-num">
                          <div>{formatShares(usedShares)} / {formatShares(capShares)} 股</div>
                          <progress
                            className={`exdiv-bg-cap-bar ${capBarTone(usedShares, capShares)}`}
                            max={100}
                            value={formatCapUsagePct(usedShares, capShares)}
                            aria-label={`${row.label} KORU 硬帽进度`}
                          />
                        </td>
                        <td className="exdiv-bg-num">
                          <div>{formatUsdAbs(row.equityUsd)}</div>
                          <div className="muted">IM {formatUsdAbs(row.imUsd, 0)} / MM {formatUsdAbs(row.mmUsd, 0)}</div>
                        </td>
                        <td>
                          {(row.externalPositionCount ?? 0) > 0 ? (
                            <span className="exdiv-tag warn">外部 {row.externalPositionCount} 笔（不误平）</span>
                          ) : (
                            <span className="exdiv-tag ok">归属清晰</span>
                          )}
                        </td>
                        <td>
                          <div className="exdiv-bg-mini-actions">
                            <button
                              type="button"
                              className="button secondary exdiv-btn-sm"
                              disabled={vm.busy}
                              onClick={() => void vm.onUpdateOkxAccount({
                                accountId: row.accountId,
                                label: row.label,
                                enabled: !row.enabled,
                                maxKoruShares: row.maxKoruShares ? String(row.maxKoruShares) : '',
                                maxHynixUsd: row.maxHynixUsd ? String(row.maxHynixUsd) : '',
                              })}
                            >
                              {row.enabled ? '停用' : '启用'}
                            </button>
                            <button type="button" className="button secondary exdiv-btn-sm" disabled={vm.busy} onClick={() => openEdit(row)}>
                              硬帽
                            </button>
                            {row.kind === 'dedicated' || !row.kind ? (
                              <button type="button" className="button secondary exdiv-btn-sm" disabled={vm.busy} onClick={() => openRotate(row)}>
                                轮换
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="button secondary exdiv-btn-sm"
                              disabled={vm.busy}
                              onClick={() => {
                                vm.setCloseForm(prev => ({ ...prev, targetAccountId: row.accountId }));
                                void vm.onPreviewAction('close', true);
                              }}
                            >
                              只减
                            </button>
                            <button
                              type="button"
                              className="button secondary exdiv-btn-sm"
                              disabled={vm.busy}
                              onClick={() => {
                                vm.setRepairAccountId(row.accountId);
                                vm.setRepairMode('reduce_residual');
                                void vm.onPreviewAction('repair');
                              }}
                            >
                              <Wrench size={12} aria-hidden="true" /> 修复
                            </button>
                            <button
                              type="button"
                              className="button secondary exdiv-btn-sm"
                              disabled={vm.busy}
                              onClick={() => vm.setHandoffAccountId(row.accountId)}
                            >
                              L233 交接
                            </button>
                            <button
                              type="button"
                              className="button danger exdiv-btn-sm"
                              disabled={vm.busy}
                              onClick={() => void vm.onRemoveOkxAccount(row.accountId, row.label)}
                            >
                              <Trash2 size={12} aria-hidden="true" /> 移除
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {editingOkxId ? (
            <div className="exdiv-bg-inline-edit">
              <strong>编辑 OKX 账户参数（{editingOkxId}）</strong>
              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>标签</span>
                  <input value={editLabel} onChange={e => setEditLabel(e.target.value)} />
                </label>
                <label className="exdiv-field">
                  <span>KORU 硬帽（股）</span>
                  <input value={editMaxKoruShares} onChange={e => setEditMaxKoruShares(e.target.value)} placeholder={String(DEFAULT_SWEET_SPOT_CAPS.okxKoruMaxShares)} />
                </label>
                <label className="exdiv-field">
                  <span>海力士单合约硬帽（USD）</span>
                  <input value={editMaxHynixUsd} onChange={e => setEditMaxHynixUsd(e.target.value)} placeholder={String(DEFAULT_SWEET_SPOT_CAPS.okxHynixPerContractUsd)} />
                </label>
              </div>
              <label className="exdiv-bg-check-row">
                <input type="checkbox" checked={editEnabled} onChange={e => setEditEnabled(e.target.checked)} />
                <span>启用该账户参与轮转执行</span>
              </label>
              <div className="exdiv-form-actions">
                <button
                  type="button"
                  className="button primary exdiv-btn-sm"
                  disabled={vm.busy}
                  onClick={() => {
                    void vm.onUpdateOkxAccount({
                      accountId: editingOkxId,
                      label: editLabel,
                      enabled: editEnabled,
                      maxKoruShares: editMaxKoruShares,
                      maxHynixUsd: editMaxHynixUsd,
                    }).then(ok => { if (ok) setEditingOkxId(null); });
                  }}
                >
                  保存更新
                </button>
                <button type="button" className="button secondary exdiv-btn-sm" onClick={() => setEditingOkxId(null)}>
                  取消
                </button>
              </div>
            </div>
          ) : null}

          {rotatingOkxId ? (
            <div className="exdiv-bg-inline-edit">
              <strong>轮换 OKX 专户凭据（{rotatingOkxId}）</strong>
              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>新 API Key</span>
                  <input value={vm.okxRotateApiKey} onChange={e => vm.setOkxRotateApiKey(e.target.value)} autoComplete="off" />
                </label>
                <label className="exdiv-field">
                  <span>新 API Secret</span>
                  <input type="password" value={vm.okxRotateApiSecret} onChange={e => vm.setOkxRotateApiSecret(e.target.value)} autoComplete="new-password" />
                </label>
                <label className="exdiv-field">
                  <span>新 Passphrase</span>
                  <input type="password" value={vm.okxRotatePassphrase} onChange={e => vm.setOkxRotatePassphrase(e.target.value)} autoComplete="new-password" />
                </label>
              </div>
              <div className="exdiv-form-actions">
                <button
                  type="button"
                  className="button primary exdiv-btn-sm"
                  disabled={vm.busy}
                  onClick={() => {
                    void vm.onRotateOkxCredentials(rotatingOkxId).then(ok => { if (ok) setRotatingOkxId(null); });
                  }}
                >
                  核验并轮换凭据
                </button>
                <button type="button" className="button secondary exdiv-btn-sm" onClick={() => { vm.clearOkxRotateSecrets(); setRotatingOkxId(null); }}>
                  取消并清空
                </button>
              </div>
            </div>
          ) : null}

          <details>
            <summary className="muted">+ 新增 OKX 专户或接入平台复用账户</summary>
            <div className="exdiv-stack">
              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>来源类型</span>
                  <select value={vm.okxAddKind} onChange={e => vm.setOkxAddKind(e.target.value as 'dedicated' | 'native' | 'oil')}>
                    <option value="dedicated">独立专户（录入密钥）</option>
                    <option value="native">复用平台 native OKX</option>
                    <option value="oil">复用平台 oil OKX</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>唯一标签</span>
                  <input value={vm.okxAddLabel} onChange={e => vm.setOkxAddLabel(e.target.value)} placeholder="例如：OKX-子户A" autoComplete="off" />
                </label>
                <label className="exdiv-field">
                  <span>KORU 硬帽（股，可选）</span>
                  <input value={vm.okxAddMaxKoruShares} onChange={e => vm.setOkxAddMaxKoruShares(e.target.value)} placeholder={String(DEFAULT_SWEET_SPOT_CAPS.okxKoruMaxShares)} />
                </label>
                <label className="exdiv-field">
                  <span>海力士硬帽（USD，可选）</span>
                  <input value={vm.okxAddMaxHynixUsd} onChange={e => vm.setOkxAddMaxHynixUsd(e.target.value)} placeholder={String(DEFAULT_SWEET_SPOT_CAPS.okxHynixPerContractUsd)} />
                </label>
                {vm.okxAddKind === 'dedicated' ? (
                  <>
                    <label className="exdiv-field">
                      <span>API Key</span>
                      <input value={vm.okxAddApiKey} onChange={e => vm.setOkxAddApiKey(e.target.value)} autoComplete="off" />
                    </label>
                    <label className="exdiv-field">
                      <span>API Secret</span>
                      <input type="password" value={vm.okxAddApiSecret} onChange={e => vm.setOkxAddApiSecret(e.target.value)} autoComplete="new-password" />
                    </label>
                    <label className="exdiv-field">
                      <span>Passphrase</span>
                      <input type="password" value={vm.okxAddPassphrase} onChange={e => vm.setOkxAddPassphrase(e.target.value)} autoComplete="new-password" />
                    </label>
                  </>
                ) : null}
              </div>
              <div className="exdiv-form-actions">
                <button type="button" className="button primary exdiv-btn-sm" disabled={vm.busy || vm.pollBlocked} onClick={() => void vm.onAddOkxAccount()}>
                  核验并加入 OKX 账户池
                </button>
                <button type="button" className="button secondary exdiv-btn-sm" onClick={vm.clearOkxAddSecrets}>
                  清空密钥
                </button>
              </div>
            </div>
          </details>
        </div>
      </div>
    </section>
  );
}
