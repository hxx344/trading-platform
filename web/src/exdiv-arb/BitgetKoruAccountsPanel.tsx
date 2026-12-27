// Bitget 主号 + 对手所切换（Binance 单号 / OKX 单号或多号池）账户管理面板。
// 所有字段与 src/exdiv-arb/bitget-koru/types.ts BitgetKoruAccountView 1:1 对齐。
import { useState } from 'react';
import { KeyRound, ShieldAlert, Trash2, Wrench } from 'lucide-react';
import { Callout } from '../StateViews.tsx';
import {
  accountExternalPositionCount,
  accountKoruTotalShares,
  accountMaxContractNotionalUsd,
  capBarTone,
  DEFAULT_SWEET_SPOT_CAPS,
  externalPositionsForVenue,
  formatCapUsagePct,
  formatShares,
  formatUsdAbs,
  MAX_OKX_POOL_DEDICATED_ACCOUNTS,
  POOL_FAULT_POLICY_LABELS,
  type BinanceAccountMode,
  tradingAccountText,
  type BitgetKoruAccountSource,
  type BitgetKoruAccountView,
  type BitgetKoruStateView,
  type CounterVenue,
  type PoolFaultPolicy,
} from './bitget-koru-form.ts';
import type { BitgetKoruVm } from './use-bitget-koru.ts';

function statusToneClass(status: BitgetKoruAccountView['status']): string {
  if (status === 'ready' || status === 'active_token') return 'exdiv-pill ok';
  if (status === 'attention' || status === 'unavailable') return 'exdiv-pill danger';
  if (status === 'capped') return 'exdiv-pill warn';
  return 'exdiv-pill muted-pill';
}

function statusLabel(status: BitgetKoruAccountView['status'], configured: boolean): string {
  if (!configured && status === 'missing') return '未配置';
  if (status === 'ready') return '就绪';
  if (status === 'active_token') return '持令牌执行中';
  if (status === 'capped') return '已达硬帽';
  if (status === 'attention') return '待人工核对';
  if (status === 'unavailable') return '凭据不可用';
  if (status === 'disabled') return '已停用';
  return '未配置';
}

function TradingAccountImport({ venue, state, vm }: {
  venue: 'bitget' | 'binance';
  state: BitgetKoruStateView;
  vm: BitgetKoruVm;
}) {
  const options = state.accounts.trading?.filter(a => a.venue === venue);
  const name = venue === 'bitget' ? 'Bitget' : 'Binance';
  return (
    <div className="exdiv-form-actions">
      {options?.length ? options.map(option => (
        <div className="exdiv-form-actions" key={option.importId}>
          <span className="muted">{tradingAccountText(option)}</span>
          {option.cleanupPending ? <span className="exdiv-pill warn">已导入，原专用凭据未清除</span> : null}
          {option.bound && !option.cleanupPending ? <span className="exdiv-pill ok">已导入</span> : (
            <button
              type="button"
              className="button secondary exdiv-btn-sm"
              disabled={vm.busy || vm.pollBlocked || !!state.activeJob || state.ledgerBlocked}
              onClick={() => void vm.onImportAccount(option)}
            >
              {option.cleanupPending ? '重新导入并清除旧凭据' : '从交易账户导入'}
            </button>
          )}
        </div>
      )) : <span className="muted">暂无可导入的 {name} 交易账户</span>}
      <a href={`#/native-accounts/${venue}`}>管理交易账户</a>
    </div>
  );
}

export function BitgetKoruAccountsPanel({
  state,
  vm,
}: {
  state: BitgetKoruStateView;
  vm: BitgetKoruVm;
}) {
  const { accounts, config, market, risk, tokenHolderUid } = state;
  const activeVenue: CounterVenue = vm.configDraft?.counterVenue ?? config.counterVenue;
  const faultPolicy: PoolFaultPolicy = vm.configDraft?.poolFaultPolicy ?? config.poolFaultPolicy;

  const bgExt = externalPositionsForVenue(risk, 'bitget');
  const bnExt = externalPositionsForVenue(risk, 'binance');
  const okxExt = externalPositionsForVenue(risk, 'okx');

  const [editingOkxId, setEditingOkxId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editEnabled, setEditEnabled] = useState(true);
  const [editMaxKoruSharesOverride, setEditMaxKoruSharesOverride] = useState('');
  const [editMaxHynixUsdOverride, setEditMaxHynixUsdOverride] = useState('');
  const [rotatingOkxId, setRotatingOkxId] = useState<string | null>(null);

  const openEdit = (row: BitgetKoruAccountView) => {
    setRotatingOkxId(null);
    setEditingOkxId(row.accountId);
    setEditLabel(row.label);
    setEditEnabled(row.enabled);
    setEditMaxKoruSharesOverride(row.maxKoruSharesOverride !== null ? String(row.maxKoruSharesOverride) : '');
    setEditMaxHynixUsdOverride(row.maxHynixUsdOverride !== null ? String(row.maxHynixUsdOverride) : '');
  };

  const openRotate = (row: BitgetKoruAccountView) => {
    setEditingOkxId(null);
    vm.clearOkxRotateSecrets();
    setRotatingOkxId(row.accountId);
  };

  const bgAcc = accounts.bitget;
  const bnAcc = accounts.binance;
  const okxList = accounts.okx;

  const bgCapUsed = accountMaxContractNotionalUsd(bgAcc, market.legs);
  const bgCapLimit = config.caps.bitgetPerContractUsd ?? DEFAULT_SWEET_SPOT_CAPS.bitgetPerContractUsd;
  const bnCapUsed = accountMaxContractNotionalUsd(bnAcc, market.legs);
  const bnCapLimit = config.caps.binanceKoruUsd ?? DEFAULT_SWEET_SPOT_CAPS.binanceKoruUsd;

  return (
    <section className="panel" id="bk-accounts" data-testid="bg-accounts-panel">
      <div className="panel-heading">
        <div className="exdiv-bg-panel-head">
          <div>
            <h2>账户与凭据池管理</h2>
            <p className="muted">
              可直接使用「交易账户」中已启用的账户，无需重填密钥。导入后依赖原账户，移除来源将停用该绑定。资产账本只读密钥不可用。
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
            className={`exdiv-bg-account-card is-active${bgAcc.status === 'attention' ? ' is-attention' : ''}`}
            data-testid="bg-account-bitget"
          >
            <div className="exdiv-bg-panel-head">
              <strong>Bitget 主账户（仅允许多 KORU + 空海力士）</strong>
              <span className={statusToneClass(bgAcc.status)}>
                {statusLabel(bgAcc.status, bgAcc.configured)}
              </span>
            </div>
            <div className="exdiv-mono-sub">
              标签：{bgAcc.label} · 来源：{bgAcc.source} · UID：{bgAcc.uidMasked ?? '—'} · Key：{bgAcc.apiKeyMasked ?? '—'} · 模式：{bgAcc.posMode ?? '—'} / {bgAcc.accountMode ?? 'cross'}
            </div>
            <div className="exdiv-summary-strip">
              <span>权益：{formatUsdAbs(bgAcc.equityUsd)}</span>
              <span>可用：{formatUsdAbs(bgAcc.availableUsd)}</span>
              <span>IM：{formatUsdAbs(bgAcc.imUsd)}</span>
              <span>MM：{formatUsdAbs(bgAcc.mmUsd)}</span>
            </div>
            {bgAcc.error || bgAcc.attentionReason ? (
              <div className="exdiv-unverified-note">{bgAcc.attentionReason ?? bgAcc.error}</div>
            ) : null}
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
                {bgExt.map(p => `${p.symbol} ${p.side} ${formatShares(p.externalQty)} 股`).join('；')}
              </div>
            ) : (
              <div className="exdiv-bg-l205-box is-owned">本模块归属清晰：未检测到 Bitget 外部存量仓位。</div>
            )}
            <TradingAccountImport venue="bitget" state={state} vm={vm} />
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
                    <input data-testid="bg-cred-bitget-key" value={vm.bitgetApiKey} onChange={e => vm.setBitgetApiKey(e.target.value)} autoComplete="off" />
                  </label>
                  <label className="exdiv-field">
                    <span>API Secret</span>
                    <input data-testid="bg-cred-bitget-secret" type="password" value={vm.bitgetApiSecret} onChange={e => vm.setBitgetApiSecret(e.target.value)} autoComplete="new-password" />
                  </label>
                  <label className="exdiv-field">
                    <span>Passphrase</span>
                    <input data-testid="bg-cred-bitget-pass" type="password" value={vm.bitgetPassphrase} onChange={e => vm.setBitgetPassphrase(e.target.value)} autoComplete="new-password" />
                  </label>
                </div>
                <div className="exdiv-form-actions">
                  <button
                    type="button"
                    className="button primary exdiv-btn-sm"
                    data-testid="bg-cred-bitget-save"
                    disabled={vm.busy || vm.pollBlocked}
                    onClick={() => void vm.onSaveBitgetAccount()}
                  >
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
            className={`exdiv-bg-account-card${activeVenue === 'binance' ? ' is-active' : ''}${bnAcc.status === 'attention' ? ' is-attention' : ''}`}
            data-testid="bg-account-binance"
          >
            <div className="exdiv-bg-panel-head">
              <strong>Binance 对手单号{activeVenue === 'binance' ? '（当前启用）' : ''}</strong>
              <span className={statusToneClass(bnAcc.status)}>
                {statusLabel(bnAcc.status, bnAcc.configured)}
              </span>
            </div>
            <div className="exdiv-mono-sub">
              标签：{bnAcc.label} · 来源：{bnAcc.source} · UID：{bnAcc.uidMasked ?? '—'} · Key：{bnAcc.apiKeyMasked ?? '—'} · 模式：{bnAcc.accountMode ?? '—'}
            </div>
            <div className="exdiv-summary-strip">
              <span>权益：{formatUsdAbs(bnAcc.equityUsd)}</span>
              <span>可用：{formatUsdAbs(bnAcc.availableUsd)}</span>
              <span>IM：{formatUsdAbs(bnAcc.imUsd)}</span>
              <span>MM：{formatUsdAbs(bnAcc.mmUsd)}</span>
            </div>
            {bnAcc.error || bnAcc.attentionReason ? (
              <div className="exdiv-unverified-note">{bnAcc.attentionReason ?? bnAcc.error}</div>
            ) : null}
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
                <ShieldAlert size={13} aria-hidden="true" /> L205 外部存量仓位（计入档位但不误平）：
                {bnExt.map(p => `${p.symbol} ${p.side} 外部 ${formatShares(p.externalQty)} 股 / 本模块 ${formatShares(p.moduleOwnedQty)} 股`).join('；')}
              </div>
            ) : (
              <div className="exdiv-bg-l205-box is-owned">本模块归属清晰：未检测到 Binance 外部存量仓位。</div>
            )}
            <TradingAccountImport venue="binance" state={state} vm={vm} />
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
                    <select value={vm.binanceAccountMode} onChange={e => vm.setBinanceAccountMode(e.target.value as BinanceAccountMode)}>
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
              {okxExt.map(p => `${p.uidMasked} ${p.symbol} 外部 ${formatShares(p.externalQty)} 股`).join('；')}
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
                    const isHolder = row.status === 'active_token' || Boolean(tokenHolderUid && row.uidMasked === tokenHolderUid);
                    const isAttn = row.status === 'attention';
                    const capShares = row.maxKoruSharesOverride ?? config.caps.okxKoruMaxShares ?? DEFAULT_SWEET_SPOT_CAPS.okxKoruMaxShares;
                    const usedShares = accountKoruTotalShares(row);
                    const extCount = accountExternalPositionCount(row);
                    return (
                      <tr
                        key={row.accountId}
                        className={isAttn ? 'is-attention-row' : isHolder ? 'is-token-holder' : !row.enabled ? 'is-row-muted' : undefined}
                      >
                        <td>
                          <strong>{row.label}</strong>
                          <div className="muted">
                            {row.source} {row.sharedMainUidGroup ? `· 组 ${row.sharedMainUidGroup}` : ''} {isHolder ? <span className="exdiv-bg-token-badge">持令牌</span> : null}
                          </div>
                        </td>
                        <td className="exdiv-mono-sub">
                          <div>UID：{row.uidMasked ?? '—'}</div>
                          <div>Key：{row.apiKeyMasked ?? '—'}</div>
                        </td>
                        <td>
                          <span className={statusToneClass(row.enabled ? row.status : 'disabled')}>
                            {row.enabled ? statusLabel(row.status, row.configured) : '已停用'}
                          </span>
                          {row.attentionReason || row.error ? (
                            <div className="exdiv-unverified-note">{row.attentionReason ?? row.error}</div>
                          ) : null}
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
                          {extCount > 0 ? (
                            <span className="exdiv-tag warn">外部 {extCount} 笔（不误平）</span>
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
                                maxKoruSharesOverride: row.maxKoruSharesOverride !== null ? String(row.maxKoruSharesOverride) : '',
                                maxHynixUsdOverride: row.maxHynixUsdOverride !== null ? String(row.maxHynixUsdOverride) : '',
                              })}
                            >
                              {row.enabled ? '停用' : '启用'}
                            </button>
                            <button type="button" className="button secondary exdiv-btn-sm" disabled={vm.busy} onClick={() => openEdit(row)}>
                              硬帽
                            </button>
                            {row.source === 'dedicated' ? (
                              <button type="button" className="button secondary exdiv-btn-sm" disabled={vm.busy} onClick={() => openRotate(row)}>
                                轮换
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="button secondary exdiv-btn-sm"
                              disabled={vm.busy}
                              onClick={() => {
                                vm.setCloseForm(prev => ({ ...prev, mode: 'full', targetAccountId: row.accountId }));
                                void vm.onPreviewAction('close', { forceFullClose: true, accountId: row.accountId });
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
                                void vm.onPreviewAction('repair', { repairMode: 'reduce_residual', accountId: row.accountId });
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
                  <input value={editMaxKoruSharesOverride} onChange={e => setEditMaxKoruSharesOverride(e.target.value)} placeholder={String(DEFAULT_SWEET_SPOT_CAPS.okxKoruMaxShares)} />
                </label>
                <label className="exdiv-field">
                  <span>海力士单合约硬帽（USD）</span>
                  <input value={editMaxHynixUsdOverride} onChange={e => setEditMaxHynixUsdOverride(e.target.value)} placeholder={String(DEFAULT_SWEET_SPOT_CAPS.okxHynixPerContractUsd)} />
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
                      maxKoruSharesOverride: editMaxKoruSharesOverride,
                      maxHynixUsdOverride: editMaxHynixUsdOverride,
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
                  <select value={vm.okxAddSource} onChange={e => vm.setOkxAddSource(e.target.value as BitgetKoruAccountSource)}>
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
                  <input value={vm.okxAddMaxKoruSharesOverride} onChange={e => vm.setOkxAddMaxKoruSharesOverride(e.target.value)} placeholder={String(DEFAULT_SWEET_SPOT_CAPS.okxKoruMaxShares)} />
                </label>
                <label className="exdiv-field">
                  <span>海力士硬帽（USD，可选）</span>
                  <input value={vm.okxAddMaxHynixUsdOverride} onChange={e => vm.setOkxAddMaxHynixUsdOverride(e.target.value)} placeholder={String(DEFAULT_SWEET_SPOT_CAPS.okxHynixPerContractUsd)} />
                </label>
                {vm.okxAddSource === 'dedicated' ? (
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
