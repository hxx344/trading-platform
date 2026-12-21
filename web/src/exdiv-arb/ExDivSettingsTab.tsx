import { SlidersHorizontal, Wallet } from 'lucide-react';
import type { ExDivAccountsView, ExDivBinanceSource, ExDivMode, ExDivSettings } from '../../../src/exdiv-arb/types.ts';
import type { SettingsDraft } from './exdiv-arb-form.ts';
import { Callout } from '../StateViews.tsx';

export interface ExDivSettingsTabProps {
  serverSettings: ExDivSettings;
  accounts: ExDivAccountsView;
  settingsDraft: SettingsDraft;
  onUpdateSettingsDraft: (updater: (prev: SettingsDraft) => SettingsDraft) => void;
  onReloadLatestSettings: () => void;
  settingsDirty: boolean;
  bnApiKey: string;
  onBnApiKeyChange: (value: string) => void;
  bnApiSecret: string;
  onBnApiSecretChange: (value: string) => void;
  bnAccountMode: 'standard' | 'portfolio-margin';
  onBnAccountModeChange: (value: 'standard' | 'portfolio-margin') => void;
  hlAddress: string;
  onHlAddressChange: (value: string) => void;
  hlMaster: string;
  onHlMasterChange: (value: string) => void;
  hlPrivateKey: string;
  onHlPrivateKeyChange: (value: string) => void;
  busy: boolean;
  pollBlocked: boolean;
  onSaveSettings: () => void;
  onSaveDedicatedBinance: () => void;
  onResetDedicatedBinance: () => void;
  onSaveHl: () => void;
  onResetHl: () => void;
}

export function ExDivSettingsTab({
  serverSettings, accounts, settingsDraft, onUpdateSettingsDraft, onReloadLatestSettings, settingsDirty,
  bnApiKey, onBnApiKeyChange, bnApiSecret, onBnApiSecretChange, bnAccountMode, onBnAccountModeChange,
  hlAddress, onHlAddressChange, hlMaster, onHlMasterChange, hlPrivateKey, onHlPrivateKeyChange,
  busy, pollBlocked, onSaveSettings, onSaveDedicatedBinance, onResetDedicatedBinance, onSaveHl, onResetHl,
}: ExDivSettingsTabProps) {
  const patchDraft = (patch: Partial<SettingsDraft>) => {
    onUpdateSettingsDraft(s => ({ ...s, ...patch }));
  };

  return (
    <div className="exdiv-stack">
      <section className="panel">
        <div className="panel-heading">
          <h2><SlidersHorizontal size={15} aria-hidden="true" /> CrossEx 实盘与风控参数</h2>
        </div>
        <div className="exdiv-card-body">
          {settingsDirty && serverSettings.revision > settingsDraft.revision ? (
            <Callout tone="warning">
              配置已在其他窗口更新为 v{serverSettings.revision}（当前草稿基于 v{settingsDraft.revision}）。保存将被拒绝以避免覆盖他处修改。{' '}
              <button
                type="button"
                className="button secondary exdiv-btn-sm"
                onClick={onReloadLatestSettings}
              >
                载入最新设置
              </button>
            </Callout>
          ) : null}
          <div className="exdiv-grid">
            <label className="exdiv-field">
              <span>模块运行模式</span>
              <select
                value={settingsDraft.mode}
                onChange={e => patchDraft({ mode: e.target.value as ExDivMode })}
              >
                <option value="monitor">仅监控与测算</option>
                <option value="shadow">Shadow 模拟盘</option>
                <option value="live">实盘（仅 CrossEx）</option>
              </select>
            </label>
            <label className="exdiv-field">
              <span>旧仓核对来源（只读）</span>
              <select
                value={settingsDraft.binanceSource}
                onChange={e => patchDraft({ binanceSource: e.target.value as ExDivBinanceSource })}
              >
                <option value="oil">复用主服务 oil Binance（带 L205 隔离）</option>
                <option value="dedicated">使用本模块独立 Binance 子账号</option>
              </select>
            </label>
            <label className="exdiv-field">
              <span>榜单默认 Leg 1 名义（USD）</span>
              <input value={settingsDraft.defaultNotionalUsd} onChange={e => patchDraft({ defaultNotionalUsd: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>单次最大 Leg 1 名义（USD）</span>
              <input value={settingsDraft.maxSingleNotionalUsd} onChange={e => patchDraft({ maxSingleNotionalUsd: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>实盘最大滑点保护（bp）</span>
              <input value={settingsDraft.maxSlippageBp} onChange={e => patchDraft({ maxSlippageBp: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>盘口新鲜度上限（ms）</span>
              <input value={settingsDraft.maxQuoteAgeMs} onChange={e => patchDraft({ maxQuoteAgeMs: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>CrossEx 单边费率（bp）</span>
              <input inputMode="decimal" value={settingsDraft.crossFeeBp} onChange={e => patchDraft({ crossFeeBp: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>失败额外损失（bp）</span>
              <input inputMode="decimal" value={settingsDraft.stressBp} onChange={e => patchDraft({ stressBp: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>最低净盈亏比</span>
              <input inputMode="decimal" value={settingsDraft.minRewardRisk} onChange={e => patchDraft({ minRewardRisk: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>双空调仓预算（bp）</span>
              <input inputMode="decimal" value={settingsDraft.rebalanceBudgetBp} onChange={e => patchDraft({ rebalanceBudgetBp: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>模拟 Binance Taker 费率（bp）</span>
              <input value={settingsDraft.binanceTakerFeeBp} onChange={e => patchDraft({ binanceTakerFeeBp: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>模拟 Hyperliquid Taker 费率（bp）</span>
              <input value={settingsDraft.hlTakerFeeBp} onChange={e => patchDraft({ hlTakerFeeBp: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>飞书机会告警阈值（bp）</span>
              <input value={settingsDraft.alertMinNetYieldBp} onChange={e => patchDraft({ alertMinNetYieldBp: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>除息后默认持有（分钟）</span>
              <input value={settingsDraft.defaultExitHoldMinutes} onChange={e => patchDraft({ defaultExitHoldMinutes: e.target.value })} />
            </label>
            <label className="exdiv-check-inline">
              <input
                type="checkbox"
                checked={settingsDraft.alertOpportunityEnabled}
                onChange={e => patchDraft({ alertOpportunityEnabled: e.target.checked })}
              />
              启用飞书高净收益机会提醒（4h 去重）
            </label>
            <label className="exdiv-field">
              <span>Binance 分红豁免名单（逗号或空格分隔，可省略 USDT）</span>
              <input
                value={settingsDraft.exemptSymbols}
                placeholder="SOXSUSDT, SOXLUSDT, …"
                onChange={e => patchDraft({ exemptSymbols: e.target.value })}
              />
              <span className="muted">路径 A/B 按此名单判定豁免，路径 C 的币安腿在名单内时禁止新开。只加入币安确认豁免的合约。</span>
            </label>
          </div>
          <div className="exdiv-form-actions">
            <button type="button" className="button primary" disabled={busy || pollBlocked} onClick={onSaveSettings}>
              保存设置（基于 v{settingsDraft.revision}）
            </button>
          </div>
        </div>
      </section>

      <details className="panel exdiv-card-body"><summary>旧账户核对与凭据管理 · 不用于新单</summary>
      <div className="exdiv-two-col">
        <section className="panel">
          <div className="panel-heading">
            <h2><Wallet size={15} aria-hidden="true" /> Binance 账户（{accounts.oilBinanceAvailable ? 'oil 已可用' : 'oil 未配置'}）</h2>
          </div>
          <div className="exdiv-card-body">
            <p className="muted">
              主服务状态：{accounts.oilBinanceLabel ?? '当前服务未配置 oil Binance 账户'}。
              独立子账号状态：{accounts.dedicatedBinance.configured ? `${accounts.dedicatedBinance.maskedId}（${accounts.dedicatedBinance.extraMasked}）` : '未录入'}。
            </p>
            {accounts.dedicatedBinance.error ? <Callout tone="warning">{accounts.dedicatedBinance.error}</Callout> : null}
            <div className="exdiv-grid">
              <label className="exdiv-field">
                <span>独立子账号 API Key</span>
                <input value={bnApiKey} onChange={e => onBnApiKeyChange(e.target.value)} autoComplete="off" placeholder="仅在切换为独立子账号时需要" />
              </label>
              <label className="exdiv-field">
                <span>独立子账号 API Secret</span>
                <input type="password" value={bnApiSecret} onChange={e => onBnApiSecretChange(e.target.value)} autoComplete="off" />
              </label>
              <label className="exdiv-field">
                <span>账户模式</span>
                <select value={bnAccountMode} onChange={e => onBnAccountModeChange(e.target.value as 'standard' | 'portfolio-margin')}>
                  <option value="standard">标准 USDT 合约</option>
                  <option value="portfolio-margin">统一账户（Portfolio Margin）</option>
                </select>
              </label>
            </div>
            <div className="exdiv-form-actions">
              <button type="button" className="button primary" disabled={busy || pollBlocked || !bnApiKey || !bnApiSecret} onClick={onSaveDedicatedBinance}>
                验证并保存独立 Binance
              </button>
              {accounts.dedicatedBinance.configured ? (
                <button type="button" className="button secondary" disabled={busy || pollBlocked} onClick={onResetDedicatedBinance}>
                  移除独立凭据
                </button>
              ) : null}
            </div>
          </div>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <h2><Wallet size={15} aria-hidden="true" /> Hyperliquid xyz: 专用 API 钱包（路径 C）</h2>
          </div>
          <div className="exdiv-card-body">
            <p className="muted">
              当前状态：{accounts.hyperliquidXyz.configured
                ? `${accounts.hyperliquidXyz.maskedId} · ${accounts.hyperliquidXyz.extraMasked}（到期 ${accounts.hyperliquidXyz.validUntil?.slice(0, 10) ?? '—'}）`
                : '未录入'}。请使用独立于原生跨所的 API 钱包私钥，确保 xyz 盘已有充足 USDC 保证金。
            </p>
            {accounts.hyperliquidXyz.error ? <Callout tone="warning">{accounts.hyperliquidXyz.error}</Callout> : null}
            <div className="exdiv-grid">
              <label className="exdiv-field">
                <span>交易账户地址（0x...）</span>
                <input value={hlAddress} onChange={e => onHlAddressChange(e.target.value)} autoComplete="off" placeholder="主账户或子账户地址" />
              </label>
              <label className="exdiv-field">
                <span>所属主账户地址（子账户时填写）</span>
                <input value={hlMaster} onChange={e => onHlMasterChange(e.target.value)} autoComplete="off" placeholder="主账户直接下单时留空" />
              </label>
              <label className="exdiv-field exdiv-span-2">
                <span>主账户授权的 API 钱包私钥</span>
                <input type="password" value={hlPrivateKey} onChange={e => onHlPrivateKeyChange(e.target.value)} autoComplete="off" placeholder="仅填写 API 钱包私钥，不要填主账户私钥" />
              </label>
            </div>
            <div className="exdiv-form-actions">
              <button type="button" className="button primary" disabled={busy || pollBlocked || !hlAddress || !hlPrivateKey} onClick={onSaveHl}>
                核验并保存 HL xyz 凭据
              </button>
              {accounts.hyperliquidXyz.configured ? (
                <button type="button" className="button secondary" disabled={busy || pollBlocked} onClick={onResetHl}>
                  移除 HL 凭据
                </button>
              ) : null}
            </div>
          </div>
        </section>
      </div></details>
    </div>
  );
}
