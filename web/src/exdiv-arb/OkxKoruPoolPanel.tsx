// OKX 原生 1:3 多账户甜点档凭据池与单令牌轮转管理面板（区块 2，保留 data-testid="okx-account-panel" 与一期回退兼容）。
// 严守 CSP：零内联样式属性、硬帽进度条全部使用原生 <progress className="exdiv-okx-cap-bar is-ok|is-warn|is-danger" value max={950} />；
// 宽表包裹在 .exdiv-table-wrap 内独立横向滚动，适配 1280px 桌面与 390px 移动端。
import { KeyRound, Pencil, Plus, Power, Scale, Trash2, Wallet, Wrench } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  OKX_EWY_TIER2_CROSSOVER_SHARES,
  type OkxKoruAccountSource,
  type OkxKoruPoolAccountRow,
  type OkxKoruPoolTokenState,
  type OkxKoruStateView,
} from '../../../src/exdiv-arb/okx-koru/types.ts';
import { Callout, TableEmpty } from '../StateViews.tsx';
import { useCoarseNow } from '../use-live-resource.ts';
import { formatSignedPct } from './exdiv-arb-form.ts';
import {
  ACCOUNT_SOURCE_LABELS,
  calcEwyTierMeta,
  calcPoolEffectiveLeverage,
  formatMarginBuffer,
  JOB_ACTION_LABELS,
  POOL_ACCOUNT_KIND_LABELS,
  POOL_ACCOUNT_STATUS_LABELS,
  POOL_FAULT_POLICY_LABELS,
} from './okx-koru-form.ts';
import type { OkxKoruVm } from './use-okx-koru.ts';

const LEGACY_SOURCES: readonly OkxKoruAccountSource[] = ['dedicated', 'native', 'oil'];
const PLATFORM_SOURCES: readonly ('native' | 'oil')[] = ['native', 'oil'];

function fmtUsdOpt(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `$${value.toFixed(2)}`;
}

function tierBadgeClass(tier: 'sweet_40x' | 'buffer_zone' | 'crossed_20x'): string {
  if (tier === 'crossed_20x') return 'exdiv-okx-tier-badge is-crossed';
  if (tier === 'buffer_zone') return 'exdiv-okx-tier-badge is-buffer';
  return 'exdiv-okx-tier-badge is-sweet';
}

function statusPillClass(status: OkxKoruPoolAccountRow['status']): string {
  if (status === 'healthy') return 'exdiv-status-pill st-open';
  if (status === 'active_token') return 'exdiv-status-pill st-closing';
  if (status === 'attention') return 'exdiv-status-pill st-attention';
  return 'exdiv-status-pill st-closed';
}

function PoolTokenKpiCard({
  token,
  accounts,
  serverNow,
  receivedAt,
}: {
  token: OkxKoruPoolTokenState;
  accounts: readonly OkxKoruPoolAccountRow[];
  serverNow: number;
  receivedAt: number | null;
}) {
  const localNow = useCoarseNow(1_000, serverNow);
  const estServerNow = receivedAt !== null ? serverNow + Math.max(0, localNow - receivedAt) : serverNow;
  const cooldownRemainSec = token.cooldownUntilMs !== null
    ? Math.max(0, Math.ceil((token.cooldownUntilMs - estServerNow) / 1_000))
    : 0;

  const labelById = new Map(accounts.map(a => [a.accountId, a.label]));
  const orderText = token.rotationOrder.length > 0
    ? token.rotationOrder.map(id => labelById.get(id) ?? id).join(' → ')
    : '暂无可轮转账户';

  return (
    <div className="exdiv-koru-card">
      <div className="exdiv-koru-label">全局单令牌活跃账户与轮转进度</div>
      <div className={`exdiv-koru-val ${token.pausedByFault ? 'danger' : token.holderAccountId ? 'ok' : ''}`}>
        {token.holderLabel
          ? `${token.holderLabel}（${token.holderUidMasked ?? '—'}）`
          : token.pausedByFault
            ? '故障暂停中'
            : '单令牌空闲'}
      </div>
      <div className="exdiv-koru-sub">
        {token.totalPlannedSteps > 0
          ? `进度 ${token.currentStepIndex}/${token.totalPlannedSteps}${token.action ? ` · ${JOB_ACTION_LABELS[token.action]}` : ''}`
          : '当前无执行中轮转'}
        {token.cooldownUntilMs !== null
          ? (cooldownRemainSec > 0 ? ` · 批间冷却 ${cooldownRemainSec}s` : ' · 冷却已就绪')
          : ''}
      </div>
      <div className="exdiv-koru-sub">顺位：{orderText}</div>
    </div>
  );
}

interface InlineEditDraft {
  accountId: string;
  label: string;
  enabled: boolean;
  maxEwySharesOverride: string;
  maxKoruSharesOverride: string;
}

function LegacyAccountPanel({
  state,
  vm,
}: {
  state: OkxKoruStateView;
  vm: OkxKoruVm;
}) {
  const { account, position, activeJob } = state;
  const { busy, pollBlocked } = vm;
  const sourceSwitchLocked = position.status !== 'flat' || Boolean(activeJob);

  return (
    <section className="panel" data-testid="okx-account-panel">
      <div className="panel-heading">
        <h2><Wallet size={15} aria-hidden="true" /> OKX 原生全仓账户（Cross）</h2>
        <div className="exdiv-header-actions">
          <span className={`exdiv-pill ${account.ready ? 'ok' : 'warn'}`}>
            {account.ready ? '全仓账户就绪' : '账户未就绪'}
          </span>
          <span className="exdiv-pill muted-pill">
            当前来源：{ACCOUNT_SOURCE_LABELS[account.activeSource]}
          </span>
        </div>
      </div>
      <div className="exdiv-card-body">
        <Callout tone="info">
          {account.readOnlyAssetNote || '资产总账 OKX Key 为只读用途，不参与本策略下单。本策略仅支持 OKX 原生全仓（cross）主/子账户，独立维护台账与 L205 同 UID 互斥。'}
        </Callout>

        {account.error ? <Callout tone="warning">当前账户状态提示：{account.error}</Callout> : null}

        <div className="exdiv-okx-source-grid" role="group" aria-label="OKX 账户来源切换">
          {LEGACY_SOURCES.map(src => {
            const info = account.sources[src];
            const active = account.activeSource === src;
            return (
              <div key={src} className={`exdiv-okx-source-card${active ? ' active' : ''}`}>
                <div className="exdiv-cell-title">
                  <strong>{ACCOUNT_SOURCE_LABELS[src]}</strong>
                  {active ? <span className="exdiv-tag ok">当前启用</span> : null}
                  <span className={`exdiv-tag ${info.available && info.crossOnlyOk ? 'ok' : 'warn'}`}>
                    {info.configured
                      ? info.crossOnlyOk
                        ? '全仓可用'
                        : info.accountMode === 'isolated'
                          ? '逐仓不支持'
                          : '未就绪'
                      : '未配置'}
                  </span>
                </div>
                <div className="exdiv-mono-sub">
                  UID：{info.uidMasked ?? '—'} · Key：{info.apiKeyMasked ?? '—'}
                </div>
                {info.error ? <div className="exdiv-unverified-note">{info.error}</div> : null}
                <div className="exdiv-form-actions">
                  <button
                    type="button"
                    className={`button ${active ? 'secondary' : 'primary'} exdiv-btn-sm`}
                    disabled={active || busy || pollBlocked || sourceSwitchLocked}
                    title={sourceSwitchLocked ? '存在持仓或活跃任务时禁止切换账户来源' : undefined}
                    onClick={() => void vm.onSwitchAccountSource(src)}
                  >
                    {active ? '已选定' : '切换到此来源'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="exdiv-koru-grid exdiv-okx-kpi-grid">
          <div className="exdiv-koru-card">
            <div className="exdiv-koru-label">账户 UID / Key（打码）</div>
            <div className="exdiv-koru-val">{account.uidMasked ?? '未连接'}</div>
            <div className="exdiv-koru-sub">API Key：{account.apiKeyMasked ?? '—'}</div>
          </div>
          <div className="exdiv-koru-card">
            <div className="exdiv-koru-label">持仓模式与保证金模式</div>
            <div className="exdiv-koru-val">
              {account.posMode === 'hedge'
                ? '双向持仓'
                : account.posMode === 'one-way'
                  ? '单向持仓'
                  : '待核验'}
            </div>
            <div className="exdiv-koru-sub">
              模式：{account.accountMode === 'cross' ? '全仓 cross' : account.accountMode ?? '—'}
            </div>
          </div>
          <div className="exdiv-koru-card">
            <div className="exdiv-koru-label">全仓可用 USDT / 总权益</div>
            <div className="exdiv-koru-val">
              {account.balance?.availUsdt ? `$${account.balance.availUsdt}` : '—'}
            </div>
            <div className="exdiv-koru-sub">
              权益：{account.balance?.equityUsd ? `$${account.balance.equityUsd}` : '—'}
            </div>
          </div>
          <div className="exdiv-koru-card">
            <div className="exdiv-koru-label">当前全仓杠杆档位</div>
            <div className="exdiv-koru-val">
              EWY {account.balance?.ewyLeverage ?? '—'}× / KORU {account.balance?.koruLeverage ?? '—'}×
            </div>
            <div className="exdiv-koru-sub">合约上限：EWY 50× · KORU 20×（不自动修改）</div>
          </div>
        </div>

        <div className="exdiv-form-box exdiv-okx-subbox" data-testid="okx-dedicated-form">
          <h3>OKX 专户凭据录入（600 权限独立落盘，保存/取消/切页/卸载后自动清零密钥）</h3>
          <div className="exdiv-grid">
            <label className="exdiv-field">
              <span>OKX 专户 API Key</span>
              <input
                type="text"
                autoComplete="off"
                value={vm.apiKey}
                placeholder="仅填写实盘主网全仓主/子账户 API Key"
                onChange={e => vm.setApiKey(e.target.value)}
              />
            </label>
            <label className="exdiv-field">
              <span>OKX 专户 API Secret</span>
              <input
                type="password"
                autoComplete="new-password"
                value={vm.apiSecret}
                placeholder="仅存组件内存，不落本地缓存"
                onChange={e => vm.setApiSecret(e.target.value)}
              />
            </label>
            <label className="exdiv-field">
              <span>OKX 专户 Passphrase</span>
              <input
                type="password"
                autoComplete="new-password"
                value={vm.passphrase}
                placeholder="API Key 创建口令"
                onChange={e => vm.setPassphrase(e.target.value)}
              />
            </label>
          </div>
          <div className="exdiv-form-actions">
            <button
              type="button"
              className="button primary"
              disabled={busy || pollBlocked || !vm.apiKey.trim() || !vm.apiSecret.trim() || !vm.passphrase.trim()}
              onClick={() => void vm.onSaveDedicatedAccount()}
            >
              验证并保存 OKX 专户
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy || pollBlocked || !account.sources.dedicated.configured}
              onClick={() => void vm.onResetDedicatedAccount()}
            >
              重置专户凭据
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy || (!vm.apiKey && !vm.apiSecret && !vm.passphrase)}
              onClick={vm.clearAddSecrets}
            >
              取消/清零输入
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

export function OkxKoruPoolPanel({
  state,
  vm,
}: {
  state: OkxKoruStateView;
  vm: OkxKoruVm;
}) {
  const [editDraft, setEditDraft] = useState<InlineEditDraft | null>(null);
  const poolAccounts = state.pool?.accounts;
  const { clearRotateSecrets } = vm;

  useEffect(() => {
    if (!editDraft) return;
    const target = poolAccounts?.find(a => a.accountId === editDraft.accountId);
    if (!target || target.canEdit === false || target.accountId.startsWith('orphan-')) {
      clearRotateSecrets();
      setEditDraft(null);
    }
  }, [editDraft, poolAccounts, clearRotateSecrets]);

  if (!state.pool) {
    return <LegacyAccountPanel state={state} vm={vm} />;
  }

  const { pool, account, config, activeJob } = state;
  const { summary, token, accounts, platformSources } = pool;
  const { busy, pollBlocked } = vm;
  const configRevisionStale = Boolean(vm.configDraft && config.revision > vm.configDraft.revision);

  const effLeverage = summary.effectiveLeverage
    ?? calcPoolEffectiveLeverage(summary.totalNotionalUsd, summary.totalEquityUsd);

  const editingRow = editDraft
    ? accounts.find(a => a.accountId === editDraft.accountId) ?? null
    : null;

  const openInlineEdit = (row: OkxKoruPoolAccountRow) => {
    if (row.canEdit === false || row.accountId.startsWith('orphan-')) return;
    vm.clearRotateSecrets();
    if (editDraft?.accountId === row.accountId) {
      setEditDraft(null);
      return;
    }
    setEditDraft({
      accountId: row.accountId,
      label: row.label,
      enabled: row.enabled,
      maxEwySharesOverride: row.maxEwySharesOverride === null ? '' : String(row.maxEwySharesOverride),
      maxKoruSharesOverride: row.maxKoruSharesOverride === null ? '' : String(row.maxKoruSharesOverride),
    });
  };

  const closeInlineEdit = () => {
    vm.clearRotateSecrets();
    setEditDraft(null);
  };

  const handleSaveInlineEdit = async () => {
    if (!editDraft) return;
    const ok = await vm.onUpdatePoolAccount(editDraft.accountId, {
      label: editDraft.label,
      enabled: editDraft.enabled,
      maxEwySharesOverride: editDraft.maxEwySharesOverride,
      maxKoruSharesOverride: editDraft.maxKoruSharesOverride,
    });
    if (ok) closeInlineEdit();
  };

  const handleRotateCredentials = async () => {
    if (!editingRow) return;
    const ok = await vm.onRotatePoolCredentials(editingRow.accountId);
    if (ok) vm.clearRotateSecrets();
  };

  const handleAddDedicated = async () => {
    await vm.onAddPoolAccount({
      kind: 'dedicated',
      label: vm.addAccountLabel,
      apiKey: vm.apiKey,
      apiSecret: vm.apiSecret,
      passphrase: vm.passphrase,
      maxEwySharesOverride: vm.addMaxEwyOverride,
      maxKoruSharesOverride: vm.addMaxKoruOverride,
      enabled: true,
    });
  };

  const handleAttachPlatform = async (kind: 'native' | 'oil') => {
    const baseLabel = POOL_ACCOUNT_KIND_LABELS[kind];
    const usedLabels = new Set(accounts.map(a => a.label));
    let label = baseLabel;
    let idx = 2;
    while (usedLabels.has(label)) {
      label = `${baseLabel}-${idx}`;
      idx += 1;
    }
    await vm.onAddPoolAccount({
      kind,
      label,
      maxEwySharesOverride: '',
      maxKoruSharesOverride: '',
      enabled: true,
    });
  };

  const poolDefaultEwyNum = Number(vm.configDraft?.defaultMaxEwySharesPerAccount ?? '');
  const poolDefaultAboveTier = Number.isFinite(poolDefaultEwyNum) && poolDefaultEwyNum > OKX_EWY_TIER2_CROSSOVER_SHARES;
  const addOverrideEwyNum = Number(vm.addMaxEwyOverride.trim());
  const addOverrideAboveTier = vm.addMaxEwyOverride.trim() !== '' && Number.isFinite(addOverrideEwyNum) && addOverrideEwyNum > OKX_EWY_TIER2_CROSSOVER_SHARES;
  const editOverrideEwyNum = Number(editDraft?.maxEwySharesOverride.trim() ?? '');
  const editOverrideAboveTier = Boolean(editDraft && editDraft.maxEwySharesOverride.trim() !== '' && Number.isFinite(editOverrideEwyNum) && editOverrideEwyNum > OKX_EWY_TIER2_CROSSOVER_SHARES);

  return (
    <section className="panel" data-testid="okx-account-panel">
      <div className="panel-heading">
        <h2><Wallet size={15} aria-hidden="true" /> OKX 原生 1:3 多账户甜点档池（40× 单令牌轮转）</h2>
        <div className="exdiv-header-actions">
          <span className={`exdiv-pill ${summary.readyAccountCount > 0 ? 'ok' : 'warn'}`}>
            {summary.readyAccountCount > 0
              ? `全仓账户池就绪（${summary.readyAccountCount}/${summary.enabledAccountCount}）`
              : summary.cappedAccountCount > 0
                ? `全池已满帽（${summary.cappedAccountCount}/${summary.enabledAccountCount} 户达硬帽）`
                : summary.totalAccountCount > 0
                  ? '池内暂无可开仓账户'
                  : '账户池未配置'}
          </span>
          <span className={`exdiv-pill ${token.pausedByFault ? 'danger' : 'muted-pill'}`}>
            {token.pausedByFault ? '故障暂停全池' : POOL_FAULT_POLICY_LABELS[pool.faultPolicy]}
          </span>
        </div>
      </div>

      <div className="exdiv-card-body">
        <Callout tone="info">
          {account.readOnlyAssetNote || '资产总账 OKX Key 为只读用途，永不参与本策略下单。本模块仅接入 OKX 原生全仓（cross）主/子账户，按真实 UID 去重与 L205 隔离。'}
        </Callout>

        {token.pausedByFault ? (
          <Callout tone="error">
            全池故障保护已触发：{token.pauseReason ?? '存在待人工核对（attention）账户且当前策略为暂停全池，已冻结新开仓与续批。'}
          </Callout>
        ) : null}

        {account.error && accounts.length === 0 ? (
          <Callout tone="warning">账户池提示：{account.error}</Callout>
        ) : null}

        {/* === 多账户池与甜点档总览 4 KPI 卡 === */}
        <div className="exdiv-koru-grid exdiv-okx-kpi-grid" data-testid="okx-pool-overview">
          <div className="exdiv-koru-card">
            <div className="exdiv-koru-label">全池 EWY / KORU 持仓与 40× 甜点帽</div>
            <div className="exdiv-koru-val">
              {summary.totalEwyQty} 股 EWY / {summary.totalKoruQty} 张 KORU
            </div>
            <div className="exdiv-koru-sub">
              总名义 ${summary.totalNotionalUsd.toFixed(0)}（EWY ${summary.totalEwyNotionalUsd.toFixed(0)} / KORU ${summary.totalKoruNotionalUsd.toFixed(0)}）
            </div>
            <div className="exdiv-koru-sub">
              剩余 40× 甜点帽：{summary.remainingEwyCapShares} / {summary.totalEwyCapShares} 股 · KORU 余 {summary.remainingKoruCapShares} 张
            </div>
          </div>

          <div className="exdiv-koru-card">
            <div className="exdiv-koru-label">全池合计 IM / MM 与综合有效杠杆</div>
            <div className="exdiv-koru-val">
              {effLeverage !== null ? `${effLeverage.toFixed(2)}×` : '—'} · 最低缓冲 {formatMarginBuffer(summary.minMarginBufferPct)}
            </div>
            <div className="exdiv-koru-sub">
              IM {fmtUsdOpt(summary.totalImUsd)} / MM {fmtUsdOpt(summary.totalMmUsd)}
            </div>
            <div className="exdiv-koru-sub">
              可用 USDT {fmtUsdOpt(summary.totalAvailUsdt)} · 总权益 {fmtUsdOpt(summary.totalEquityUsd)}
            </div>
          </div>

          <PoolTokenKpiCard
            token={token}
            accounts={accounts}
            serverNow={state.now}
            receivedAt={vm.receivedAt}
          />

          <div className="exdiv-koru-card">
            <div className="exdiv-koru-label">故障隔离策略与账户状态</div>
            <div className="exdiv-koru-val">
              就绪 {summary.readyAccountCount} · 满帽 {summary.cappedAccountCount} · 待核 {summary.attentionAccountCount}
            </div>
            <div className="exdiv-okx-policy-group" role="group" aria-label="故障隔离策略切换">
              <button
                type="button"
                data-testid="okx-policy-pause-all"
                className={`button ${pool.faultPolicy === 'pause_all' ? 'primary' : 'secondary'} exdiv-btn-sm`}
                disabled={busy || pollBlocked || pool.faultPolicy === 'pause_all'}
                onClick={() => void vm.onSwitchPoolFaultPolicy('pause_all')}
              >
                暂停全池（默认）
              </button>
              <button
                type="button"
                data-testid="okx-policy-isolate-faulty"
                className={`button ${pool.faultPolicy === 'isolate_faulty' ? 'danger' : 'secondary'} exdiv-btn-sm`}
                disabled={busy || pollBlocked || pool.faultPolicy === 'isolate_faulty'}
                onClick={() => void vm.onSwitchPoolFaultPolicy('isolate_faulty')}
              >
                隔离故障号
              </button>
            </div>
            {summary.hasSharedMainUid ? (
              <div className="exdiv-koru-sub">
                同主号 SMP 串行保护已启用（单令牌 + L234 归零 + 调仓先减后加）
              </div>
            ) : (
              <div className="exdiv-koru-sub">
                共 {summary.totalAccountCount} 户（启用 {summary.enabledAccountCount} 户 · 池版本 r{summary.poolRevision}）
              </div>
            )}
          </div>
        </div>

        {/* === 池级默认硬帽快速配置条 === */}
        {vm.configDraft ? (
          <div className="exdiv-form-box exdiv-okx-subbox" data-testid="okx-pool-defaults-form">
            <div className="exdiv-cell-title">
              <strong>池级默认单号硬帽与 950 股 40× 红线保护</strong>
              <span className="muted">单账户未设置覆写时自动沿用此默认值</span>
            </div>
            {configRevisionStale ? (
              <Callout tone="warning">
                配置已在其他窗口更新为 v{config.revision}（当前草稿基于 v{vm.configDraft.revision}），请先载入最新配置再保存。{' '}
                <button type="button" className="button secondary exdiv-btn-sm" onClick={vm.reloadLatestConfig}>
                  载入最新配置
                </button>
              </Callout>
            ) : null}
            <div className="exdiv-grid">
              <label className="exdiv-field">
                <span>默认单号 EWY 硬帽（股，默认 935）</span>
                <input
                  inputMode="decimal"
                  value={vm.configDraft.defaultMaxEwySharesPerAccount}
                  onChange={e => vm.updateConfigDraft(d => ({ ...d, defaultMaxEwySharesPerAccount: e.target.value }))}
                />
              </label>
              <label className="exdiv-field">
                <span>默认单号 KORU 硬帽（股，默认 50000）</span>
                <input
                  inputMode="decimal"
                  value={vm.configDraft.defaultMaxKoruSharesPerAccount}
                  onChange={e => vm.updateConfigDraft(d => ({ ...d, defaultMaxKoruSharesPerAccount: e.target.value }))}
                />
              </label>
            </div>
            <label className="exdiv-check-inline">
              <input
                type="checkbox"
                data-testid="okx-pool-block-tier950-checkbox"
                checked={vm.configDraft.rebalanceBlockAboveTierLine}
                onChange={e => vm.updateConfigDraft(d => ({ ...d, rebalanceBlockAboveTierLine: e.target.checked }))}
              />
              收盘补多触碰 950 股（40× 红线）时硬顶拦截（关闭后手动调仓仍须显式勾选确认，自动调仓绝不静默跨档）
            </label>
            {poolDefaultAboveTier ? (
              <Callout tone="warning">
                当前默认 EWY 硬帽已超过 {OKX_EWY_TIER2_CROSSOVER_SHARES} 股（40× 红线），建仓越线将掉入 20× 档并抬高保证金占用。
              </Callout>
            ) : null}
            <div className="exdiv-form-actions">
              <button
                type="button"
                className="button secondary"
                disabled={busy || pollBlocked || configRevisionStale}
                onClick={() => void vm.onSavePoolDefaults()}
              >
                保存池默认硬帽
              </button>
            </div>
          </div>
        ) : null}

        {/* === 多账户明细表（独立横向滚动容器） === */}
        <div className="exdiv-table-wrap">
          {accounts.length === 0 ? (
            <TableEmpty>账户池暂无已接入的 OKX 全仓账户，请在下方录入独立专户或一键接入平台全仓账户。</TableEmpty>
          ) : (
            <table className="data exdiv-table exdiv-okx-pool-table" data-testid="okx-pool-table">
              <thead>
                <tr>
                  <th>账户 / 来源 / UID</th>
                  <th>EWY 持仓与 40× 硬帽</th>
                  <th>KORU 空单与 20× 余量</th>
                  <th>权益 / IM / MM / 缓冲率</th>
                  <th>1:3 配平偏差</th>
                  <th>状态与风控</th>
                  <th>单号快捷操作</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map(row => {
                  const isAttention = row.status === 'attention' || row.positionStatus === 'attention';
                  const isHolder = row.holdingToken || row.status === 'active_token';
                  const isMuted = !row.enabled || row.status === 'disabled' || row.status === 'unavailable';
                  const rowClass = isAttention
                    ? 'is-attention-row'
                    : isHolder
                      ? 'is-token-holder'
                      : isMuted
                        ? 'is-row-muted'
                        : undefined;
                  const tierMeta = calcEwyTierMeta(row.ewyQty, row.effectiveMaxEwyShares);
                  const canCloseSingle = row.positionStatus === 'open'
                    && (Number(row.ewyQty) > 0 || Number(row.koruQty) > 0);
                  const hasInflight = Number(row.ewyInflightQty) > 0;
                  const isEditBlocked = row.canEdit === false || row.accountId.startsWith('orphan-');
                  const editBlockedText = isEditBlocked
                    ? (row.editBlockedReason || '凭据失效的孤儿残仓仅支持核单/人工交接')
                    : null;

                  return (
                    <tr
                      key={row.accountId}
                      data-testid={`okx-pool-row-${row.accountId}`}
                      className={rowClass}
                    >
                      <td className="exdiv-mono-cell">
                        <div className="exdiv-cell-title">
                          <strong>{row.label}</strong>
                          <span className="exdiv-tag">{POOL_ACCOUNT_KIND_LABELS[row.kind]}</span>
                          {row.sharedMainUidGroup ? (
                            <span className="exdiv-tag warn">同主号 {row.sharedMainUidGroup}</span>
                          ) : null}
                        </div>
                        <div className="muted">
                          UID {row.uidMasked ?? '—'} · Key {row.apiKeyMasked ?? '—'}
                        </div>
                        <div className="muted">
                          {row.posMode === 'hedge' ? '双向持仓' : row.posMode === 'one-way' ? '单向持仓' : '持仓模式待核'}
                          {' · '}
                          {row.accountMode === 'cross' ? '全仓 cross' : row.accountMode ?? '—'}
                        </div>
                      </td>

                      <td className="exdiv-mono-cell">
                        <div className="exdiv-cell-title">
                          <strong>{tierMeta.summaryLabel}</strong>
                          <span className={tierBadgeClass(row.ewyTierStatus)}>
                            {tierMeta.tierShortLabel}
                          </span>
                        </div>
                        <progress
                          className={`exdiv-okx-cap-bar is-${tierMeta.tone}`}
                          value={tierMeta.progressValue}
                          max={OKX_EWY_TIER2_CROSSOVER_SHARES}
                          aria-label={`${row.label} EWY 硬帽水位`}
                        />
                        <div className="muted">
                          硬帽 {row.effectiveMaxEwyShares} 股 · 余 {row.ewyRemainingCapShares} 股
                          {hasInflight ? ` · 在途 ${row.ewyInflightQty} 股` : ''}
                        </div>
                      </td>

                      <td className="exdiv-mono-cell">
                        <div className="exdiv-cell-title">
                          <strong>{row.koruQty} 张</strong>
                          <span className="exdiv-okx-tier-badge is-sweet">20× 档</span>
                        </div>
                        <div className="muted">
                          上限 {row.effectiveMaxKoruShares} · 余 {row.koruRemainingCapShares} 张
                        </div>
                        <div className="muted">
                          杠杆 EWY {row.ewyLeverage ?? '—'}× / KORU {row.koruLeverage ?? '—'}×
                        </div>
                      </td>

                      <td className="exdiv-mono-cell">
                        <div>权益 {row.equityUsd ? `$${row.equityUsd}` : '—'} · 可用 {row.availUsdt ? `$${row.availUsdt}` : '—'}</div>
                        <div className="muted">
                          IM {row.imUsd ? `$${row.imUsd}` : '—'} / MM {row.mmUsd ? `$${row.mmUsd}` : '—'}
                        </div>
                        <div className="muted">
                          缓冲 {formatMarginBuffer(row.marginBufferPct)}
                          {row.mgnRatio ? ` · 保证金率 ${row.mgnRatio}` : ''}
                        </div>
                      </td>

                      <td className="exdiv-mono-cell">
                        <div>{formatSignedPct(row.driftPct)}</div>
                        <div className="muted">
                          {row.deltaEwyShares ? `差额 ${row.deltaEwyShares} 股` : '—'}
                        </div>
                      </td>

                      <td className="exdiv-mono-cell">
                        {isHolder ? (
                          <span className="exdiv-okx-token-badge">
                            持令牌 · {POOL_ACCOUNT_STATUS_LABELS[row.status]}
                          </span>
                        ) : (
                          <span className={statusPillClass(row.status)}>
                            {POOL_ACCOUNT_STATUS_LABELS[row.status]}
                          </span>
                        )}
                        {row.attentionReason ? (
                          <div className="exdiv-attention-note">{row.attentionReason}</div>
                        ) : null}
                        {row.l205BusySymbols.length > 0 ? (
                          <div className="exdiv-unverified-note">L205 占仓：{row.l205BusySymbols.join('、')}</div>
                        ) : null}
                        {row.error ? <div className="exdiv-unverified-note">{row.error}</div> : null}
                      </td>

                      <td>
                        <div className="exdiv-okx-pool-actions">
                          <button
                            type="button"
                            data-testid={`okx-pool-toggle-${row.accountId}`}
                            className="button secondary exdiv-btn-sm"
                            disabled={busy || pollBlocked || Boolean(activeJob) || isEditBlocked}
                            title={editBlockedText ?? undefined}
                            onClick={() => void vm.onTogglePoolAccountEnabled(row)}
                          >
                            <Power size={12} aria-hidden="true" /> {row.enabled ? '停用' : '启用'}
                          </button>
                          <button
                            type="button"
                            data-testid={`okx-pool-edit-${row.accountId}`}
                            className="button secondary exdiv-btn-sm"
                            disabled={busy || pollBlocked || isEditBlocked}
                            title={editBlockedText ?? undefined}
                            onClick={() => openInlineEdit(row)}
                          >
                            <Pencil size={12} aria-hidden="true" /> 编辑
                          </button>
                          <button
                            type="button"
                            data-testid={`okx-pool-close-${row.accountId}`}
                            className="button secondary exdiv-btn-sm"
                            disabled={!canCloseSingle}
                            title={!canCloseSingle ? '仅持仓中（open）且有仓位时可单号只减' : undefined}
                            onClick={() => vm.selectAccountForClose(row.accountId)}
                          >
                            <Scale size={12} aria-hidden="true" /> 单号只减
                          </button>
                          <button
                            type="button"
                            data-testid={`okx-pool-repair-${row.accountId}`}
                            className={`button ${isAttention ? 'danger' : 'secondary'} exdiv-btn-sm`}
                            onClick={() => vm.selectAccountForRepair(row.accountId)}
                          >
                            <Wrench size={12} aria-hidden="true" /> 修复/交接
                          </button>
                          <button
                            type="button"
                            data-testid={`okx-pool-remove-${row.accountId}`}
                            className="button secondary exdiv-btn-sm"
                            disabled={busy || pollBlocked || Boolean(activeJob) || !row.canRemove}
                            title={row.removeBlockedReason ?? undefined}
                            onClick={() => void vm.onRemovePoolAccount(row)}
                          >
                            <Trash2 size={12} aria-hidden="true" /> 移除
                          </button>
                        </div>
                        {editBlockedText ? (
                          <div className="muted">{editBlockedText}</div>
                        ) : null}
                        {!row.canRemove && row.removeBlockedReason && row.removeBlockedReason !== editBlockedText ? (
                          <div className="muted">{row.removeBlockedReason}</div>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* === 单号行内展开编辑与专户凭据轮换表单 === */}
        {editDraft && editingRow ? (
          <div className="exdiv-okx-inline-edit" data-testid={`okx-pool-edit-form-${editingRow.accountId}`}>
            <div className="exdiv-cell-title">
              <strong>编辑账户「{editingRow.label}」（{editingRow.uidMasked ?? editingRow.accountId}）</strong>
              <span className="exdiv-tag">{POOL_ACCOUNT_KIND_LABELS[editingRow.kind]}</span>
            </div>
            <div className="exdiv-grid">
              <label className="exdiv-field">
                <span>账户标签（1–32 字符）</span>
                <input
                  type="text"
                  value={editDraft.label}
                  onChange={e => setEditDraft(prev => prev ? { ...prev, label: e.target.value } : prev)}
                />
              </label>
              <label className="exdiv-field">
                <span>单号 EWY 硬帽覆写（股，留空沿用池默认）</span>
                <input
                  inputMode="decimal"
                  value={editDraft.maxEwySharesOverride}
                  placeholder={`默认 ${config.defaultMaxEwySharesPerAccount}`}
                  onChange={e => setEditDraft(prev => prev ? { ...prev, maxEwySharesOverride: e.target.value } : prev)}
                />
              </label>
              <label className="exdiv-field">
                <span>单号 KORU 硬帽覆写（股，留空沿用池默认）</span>
                <input
                  inputMode="decimal"
                  value={editDraft.maxKoruSharesOverride}
                  placeholder={`默认 ${config.defaultMaxKoruSharesPerAccount}`}
                  onChange={e => setEditDraft(prev => prev ? { ...prev, maxKoruSharesOverride: e.target.value } : prev)}
                />
              </label>
            </div>
            <label className="exdiv-check-inline">
              <input
                type="checkbox"
                checked={editDraft.enabled}
                onChange={e => setEditDraft(prev => prev ? { ...prev, enabled: e.target.checked } : prev)}
              />
              启用该账户参与新开仓与收盘加多轮转（停用后仍允许只减平仓与残腿修复）
            </label>
            {editOverrideAboveTier ? (
              <Callout tone="warning">
                该单号 EWY 硬帽覆写超过 {OKX_EWY_TIER2_CROSSOVER_SHARES} 股（40× 红线），建仓越线将掉入 20× 档。
              </Callout>
            ) : null}
            <div className="exdiv-form-actions">
              <button
                type="button"
                className="button primary exdiv-btn-sm"
                disabled={busy || pollBlocked || Boolean(activeJob)}
                onClick={() => void handleSaveInlineEdit()}
              >
                保存账户配置
              </button>
              <button
                type="button"
                className="button secondary exdiv-btn-sm"
                disabled={busy}
                onClick={closeInlineEdit}
              >
                取消编辑
              </button>
            </div>

            {editingRow.kind === 'dedicated' ? (
              <div className="exdiv-form-box exdiv-okx-subbox" data-testid={`okx-pool-rotate-form-${editingRow.accountId}`}>
                <div className="exdiv-cell-title">
                  <strong><KeyRound size={13} aria-hidden="true" /> 独立专户凭据轮换（同 UID 校验，密钥仅存内存）</strong>
                </div>
                <div className="exdiv-grid">
                  <label className="exdiv-field">
                    <span>新 API Key</span>
                    <input
                      type="text"
                      autoComplete="off"
                      value={vm.rotateApiKey}
                      placeholder="须属于同一 OKX UID 的全仓交易 Key"
                      onChange={e => vm.setRotateApiKey(e.target.value)}
                    />
                  </label>
                  <label className="exdiv-field">
                    <span>新 API Secret</span>
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={vm.rotateApiSecret}
                      placeholder="保存/取消/切页/卸载自动清零"
                      onChange={e => vm.setRotateApiSecret(e.target.value)}
                    />
                  </label>
                  <label className="exdiv-field">
                    <span>新 Passphrase</span>
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={vm.rotatePassphrase}
                      placeholder="API Key 创建口令"
                      onChange={e => vm.setRotatePassphrase(e.target.value)}
                    />
                  </label>
                </div>
                <div className="exdiv-form-actions">
                  <button
                    type="button"
                    className="button secondary exdiv-btn-sm"
                    disabled={
                      busy || pollBlocked || Boolean(activeJob)
                      || !vm.rotateApiKey.trim() || !vm.rotateApiSecret.trim() || !vm.rotatePassphrase.trim()
                    }
                    onClick={() => void handleRotateCredentials()}
                  >
                    验证并轮换凭据
                  </button>
                  <button
                    type="button"
                    className="button secondary exdiv-btn-sm"
                    disabled={busy || (!vm.rotateApiKey && !vm.rotateApiSecret && !vm.rotatePassphrase)}
                    onClick={vm.clearRotateSecrets}
                  >
                    清零轮换密钥
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* === 新增/录入账户区（保留 data-testid="okx-dedicated-form" 兼容一期） === */}
        <div className="exdiv-form-box exdiv-okx-subbox" data-testid="okx-dedicated-form">
          <h3><Plus size={14} aria-hidden="true" /> 新增 OKX 全仓专户或接入平台账户（0600 落盘，保存/取消/切页/卸载自动清零密钥）</h3>
          <div className="exdiv-grid">
            <label className="exdiv-field">
              <span>账户标签</span>
              <input
                type="text"
                autoComplete="off"
                value={vm.addAccountLabel}
                placeholder="例如：主户-01 / 子户-A"
                onChange={e => vm.setAddAccountLabel(e.target.value)}
              />
            </label>
            <label className="exdiv-field">
              <span>OKX 专户 API Key</span>
              <input
                type="text"
                autoComplete="off"
                value={vm.apiKey}
                placeholder="仅填写实盘主网全仓主/子账户 API Key"
                onChange={e => vm.setApiKey(e.target.value)}
              />
            </label>
            <label className="exdiv-field">
              <span>OKX 专户 API Secret</span>
              <input
                type="password"
                autoComplete="new-password"
                value={vm.apiSecret}
                placeholder="仅存组件内存，不落本地缓存"
                onChange={e => vm.setApiSecret(e.target.value)}
              />
            </label>
            <label className="exdiv-field">
              <span>OKX 专户 Passphrase</span>
              <input
                type="password"
                autoComplete="new-password"
                value={vm.passphrase}
                placeholder="API Key 创建口令"
                onChange={e => vm.setPassphrase(e.target.value)}
              />
            </label>
            <label className="exdiv-field">
              <span>单号 EWY 硬帽覆写（可选，股）</span>
              <input
                inputMode="decimal"
                value={vm.addMaxEwyOverride}
                placeholder={`留空沿用池默认 ${config.defaultMaxEwySharesPerAccount}`}
                onChange={e => vm.setAddMaxEwyOverride(e.target.value)}
              />
            </label>
            <label className="exdiv-field">
              <span>单号 KORU 硬帽覆写（可选，股）</span>
              <input
                inputMode="decimal"
                value={vm.addMaxKoruOverride}
                placeholder={`留空沿用池默认 ${config.defaultMaxKoruSharesPerAccount}`}
                onChange={e => vm.setAddMaxKoruOverride(e.target.value)}
              />
            </label>
          </div>

          {addOverrideAboveTier ? (
            <Callout tone="warning">
              单号 EWY 硬帽覆写已超过 {OKX_EWY_TIER2_CROSSOVER_SHARES} 股（40× 红线），建仓越线将掉入 20× 档。
            </Callout>
          ) : null}

          <div className="exdiv-form-actions">
            <button
              type="button"
              className="button primary"
              disabled={
                busy || pollBlocked || Boolean(activeJob)
                || !vm.addAccountLabel.trim() || !vm.apiKey.trim() || !vm.apiSecret.trim() || !vm.passphrase.trim()
              }
              onClick={() => void handleAddDedicated()}
            >
              验证并加入账户池
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy || (!vm.addAccountLabel && !vm.apiKey && !vm.apiSecret && !vm.passphrase && !vm.addMaxEwyOverride && !vm.addMaxKoruOverride)}
              onClick={() => {
                vm.clearAddSecrets();
                vm.setAddAccountLabel('');
                vm.setAddMaxEwyOverride('');
                vm.setAddMaxKoruOverride('');
              }}
            >
              取消/清零输入
            </button>
          </div>

          <div className="exdiv-two-col">
            {PLATFORM_SOURCES.map(src => {
              const info = platformSources[src];
              const canAttach = info.available && info.configured && info.crossOnlyOk && !info.alreadyInPool;
              const disabledReason = info.alreadyInPool
                ? '已接入账户池'
                : !info.available || !info.configured
                  ? '平台未配置此全仓账户'
                  : !info.crossOnlyOk
                    ? (info.error ?? (info.accountMode === 'isolated' ? '逐仓账户不支持接入' : '非全仓模式不可接入'))
                    : null;
              return (
                <div key={src} className={`exdiv-okx-source-card${info.alreadyInPool ? ' active' : ''}`}>
                  <div className="exdiv-cell-title">
                    <strong>{POOL_ACCOUNT_KIND_LABELS[src]}（{src}）</strong>
                    <span className={`exdiv-tag ${info.alreadyInPool ? 'ok' : canAttach ? 'ok' : 'warn'}`}>
                      {info.alreadyInPool ? '已在池中' : canAttach ? '全仓可接入' : '不可接入'}
                    </span>
                  </div>
                  <div className="exdiv-mono-sub">
                    UID：{info.uidMasked ?? '—'} · Key：{info.apiKeyMasked ?? '—'}
                  </div>
                  {disabledReason ? <div className="muted">{disabledReason}</div> : null}
                  <div className="exdiv-form-actions">
                    <button
                      type="button"
                      data-testid={`okx-pool-attach-${src}`}
                      className="button secondary exdiv-btn-sm"
                      disabled={busy || pollBlocked || Boolean(activeJob) || !canAttach}
                      onClick={() => void handleAttachPlatform(src)}
                    >
                      {info.alreadyInPool ? '已接入账户池' : `一键接入 ${src} 全仓账户`}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}
