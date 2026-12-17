// CEX 接针参数与风控页签：双所分馆参数、共享对冲风控与账户凭据热更换卡片。
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import type { WickStateView } from '../../../src/cex-wick/engine.ts';
import type { CexWickSetupView } from '../../../src/cex-wick/setup.ts';
import type { CatchVenueId, WickConfig } from '../../../src/cex-wick/types.ts';
import { writeTradeRequest } from '../api.ts';
import { AccountCredentialsCard } from '../CexWickSetup.tsx';
import { confirmedDomainTrade, submitDomainTrade } from '../domain-trade-requests.ts';
import { Callout } from '../StateViews.tsx';
import {
  CATCH_VENUE_LABELS,
  draftFromConfig,
  validateDraft,
  type WickConfigDraft,
  type WickVenueDraft,
} from '../cex-wick-form.ts';
import { VENUE_IDS, type WriteHandle } from './CexWickShared.tsx';

export function SettingsTab({
  state,
  setup,
  write,
  onRefresh,
  onSetupChanged,
  pollStale,
  autoOpenSetup,
  onConsumedAutoOpenSetup,
}: {
  state: WickStateView;
  setup: CexWickSetupView;
  write: WriteHandle;
  onRefresh: () => Promise<void>;
  onSetupChanged: () => Promise<void>;
  pollStale: boolean;
  autoOpenSetup: boolean;
  onConsumedAutoOpenSetup: () => void;
}) {
  const [draft, setDraft] = useState<WickConfigDraft>(() => draftFromConfig(state.config));
  const [dirty, setDirty] = useState(false);
  const [serverUpdatedWhileDirty, setServerUpdatedWhileDirty] = useState(false);
  const baseRevisionRef = useRef(state.configRevision);
  const unwindModeId = useId();

  useEffect(() => {
    if (!dirty) {
      setDraft(draftFromConfig(state.config));
      baseRevisionRef.current = state.configRevision;
      setServerUpdatedWhileDirty(false);
    } else if (state.configRevision !== baseRevisionRef.current) {
      setServerUpdatedWhileDirty(true);
    }
  }, [dirty, state.config, state.configRevision]);

  const patchShared = <K extends keyof WickConfigDraft>(key: K, value: WickConfigDraft[K]) => {
    setDirty(true);
    setDraft(prev => ({ ...prev, [key]: value }));
  };

  const patchVenue = <K extends keyof WickVenueDraft>(venue: CatchVenueId, key: K, value: WickVenueDraft[K]) => {
    setDirty(true);
    setDraft(prev => ({
      ...prev,
      venues: {
        ...prev.venues,
        [venue]: { ...prev.venues[venue], [key]: value },
      },
    }));
  };

  const reloadServerDraft = () => {
    setDraft(draftFromConfig(state.config));
    baseRevisionRef.current = state.configRevision;
    setDirty(false);
    setServerUpdatedWhileDirty(false);
  };

  const validation = useMemo(() => validateDraft(draft), [draft]);

  const handleSave = (event: FormEvent) => {
    event.preventDefault();
    if (!validation.ok || pollStale || write.busyRef.current !== null) return;
    const expectedRev = baseRevisionRef.current;
    void write.run(
      'save-config',
      async () => {
        const res = await submitDomainTrade<WickStateView>(
          'cex-wick',
          'config',
          requestId => writeTradeRequest('/api/cex-wick/config', {
            requestId,
            expectedRevision: expectedRev,
            config: validation.config,
          }),
          { accepts: reply => typeof reply?.configRevision === 'number' },
        );
        try { await onRefresh(); } catch { /* ignore refresh failure after save */ }
        return res;
      },
      res => {
        if (res.state === 'cancelled') return { tone: 'warning', text: '已取消保存参数' };
        if (res.state === 'submitted') {
          setDraft(draftFromConfig(res.value.config));
          baseRevisionRef.current = res.value.configRevision;
        }
        setDirty(false);
        setServerUpdatedWhileDirty(false);
        return res.state === 'recovered' ? confirmedDomainTrade(res.requestId) : '策略与双所参数已保存生效';
      },
    );
  };

  return <div className="cw-stack" data-cex-wick-settings>
    <section className="panel">
      <div className="section-head">
        <div>
          <h2>策略、场馆与风控参数</h2>
          <span className="small-note cw-mono">当前参数版本 v{state.configRevision} · 全局字段 + Gate / Bitget 分馆参数</span>
        </div>
        <div className="cw-actions">
          {dirty ? (
            <button type="button" className="button secondary" onClick={reloadServerDraft}>
              还原未保存修改
            </button>
          ) : null}
        </div>
      </div>
      <div className="panel-body">
        <form className="cw-form-sections" data-cex-wick-config-form onSubmit={handleSave}>
          {serverUpdatedWhileDirty ? (
            <Callout
              tone="warning"
              action={{ label: '载入最新配置', onClick: reloadServerDraft }}
            >
              后台参数版本已更新（当前 v{state.configRevision}），您有未保存的本地编辑草稿；点击“载入最新配置”可放弃当前编辑并同步。
            </Callout>
          ) : null}

          {!validation.ok ? (
            <Callout tone="error">
              <strong>参数校验未通过</strong>：{validation.error}
            </Callout>
          ) : null}

          {VENUE_IDS.map(venueId => (
            <VenueConfigFieldset
              key={venueId}
              venue={venueId}
              draft={draft.venues[venueId]}
              onChange={(key, val) => patchVenue(venueId, key, val)}
            />
          ))}

          <fieldset className="cw-fieldset">
            <legend>选币、价差基差与动量撤单保护（共享）</legend>
            <div className="cw-grid">
              <FieldInput label="扫描间隔（秒）" value={draft.scanIntervalSec} onChange={v => patchShared('scanIntervalSec', v)} />
              <FieldInput label="Binance 最小 24h 额（USD）" value={draft.minBinanceVol24hUsd} onChange={v => patchShared('minBinanceVol24hUsd', v)} />
              <FieldInput label="最大开盘价差偏离（%）" value={draft.maxPriceDivergencePct} onChange={v => patchShared('maxPriceDivergencePct', v)} />
              <FieldInput label="实时基差暂停阈值（bps）" value={draft.maxLiveBasisBps} onChange={v => patchShared('maxLiveBasisBps', v)} />
              <FieldInput label="最大资金费率绝对值（%）" value={draft.maxAbsFundingRatePct} onChange={v => patchShared('maxAbsFundingRatePct', v)} />
              <FieldInput label="结算前停挂窗口（分）" value={draft.fundingFreezeMin} onChange={v => patchShared('fundingFreezeMin', v)} />
              <FieldInput label="逆向逼近撤单阈值（bps）" value={draft.shrinkTriggerBps} onChange={v => patchShared('shrinkTriggerBps', v)} />
              <FieldInput label="正向扩张重挂阈值（bps）" value={draft.expandTriggerBps} onChange={v => patchShared('expandTriggerBps', v)} />
              <FieldInput label="最小挂单驻留（ms）" value={draft.minRestMs} onChange={v => patchShared('minRestMs', v)} />
              <FieldInput label="每分钟改撤上限" value={draft.maxRestRefreshPerMin} onChange={v => patchShared('maxRestRefreshPerMin', v)} />
              <FieldInput label="1 秒急波保护（bps）" value={draft.momentum1sBps} onChange={v => patchShared('momentum1sBps', v)} />
              <FieldInput label="5 秒急波保护（bps）" value={draft.momentum5sBps} onChange={v => patchShared('momentum5sBps', v)} />
              <FieldInput label="动量冷却（秒）" value={draft.momentumCooldownSec} onChange={v => patchShared('momentumCooldownSec', v)} />
              <FieldInput label="BTC 1m 急波阈值（bps）" value={draft.btc1mCrashBps} onChange={v => patchShared('btc1mCrashBps', v)} />
              <FieldInput label="BTC 急波额外加宽（bps）" value={draft.btcCrashExtraBps} onChange={v => patchShared('btcCrashExtraBps', v)} />
              <FieldInput label="Binance 盘口有效期（ms）" value={draft.bookFreshnessMs} onChange={v => patchShared('bookFreshnessMs', v)} />
              <FieldInput label="币种盘口超期兜底（ms）" value={draft.symbolBookFreshnessMs} onChange={v => patchShared('symbolBookFreshnessMs', v)} />
              <label className="cw-check">
                <input type="checkbox" checked={draft.excludeTopCaps} onChange={e => patchShared('excludeTopCaps', e.target.checked)} />
                <span>排除高流动性主流大盘币（BTC/ETH/SOL 等）</span>
              </label>
              <label className="cw-check">
                <input type="checkbox" checked={draft.allowMultiplier} onChange={e => patchShared('allowMultiplier', e.target.checked)} />
                <span>允许识别 1000PEPE 等倍率前缀映射</span>
              </label>
            </div>
          </fieldset>

          <fieldset className="cw-fieldset">
            <legend>Binance 对冲、Day-1 模拟校准、平仓与全局风控</legend>
            <div className="cw-grid">
              <FieldInput label="一轮 IOC 滑点保护（bps）" value={draft.hedgeSlip1Bps} onChange={v => patchShared('hedgeSlip1Bps', v)} />
              <FieldInput label="二轮 IOC 滑点保护（bps）" value={draft.hedgeSlip2Bps} onChange={v => patchShared('hedgeSlip2Bps', v)} />
              <FieldInput label="对冲最大允许点差（bps）" value={draft.hedgeMaxSpreadBps} onChange={v => patchShared('hedgeMaxSpreadBps', v)} />
              <FieldInput label="模拟对冲网络延时（ms）" value={draft.shadowHedgeDelayMs} onChange={v => patchShared('shadowHedgeDelayMs', v)} />
              <FieldInput label="模拟对冲额外滑点（bps）" value={draft.shadowHedgeSlipBps} onChange={v => patchShared('shadowHedgeSlipBps', v)} />
              <label className="cw-field" htmlFor={unwindModeId}>
                <span>平仓方式</span>
                <select
                  id={unwindModeId}
                  className="cw-input"
                  value={draft.unwindMode}
                  onChange={e => patchShared('unwindMode', e.target.value as WickConfig['unwindMode'])}
                >
                  <option value="maker_first">Maker 挂单优先 + 超时转双向 IOC（推荐）</option>
                  <option value="bilateral_ioc">立即双向 IOC 收口</option>
                </select>
              </label>
              <FieldInput label="回归目标价差（bps）" value={draft.exitTargetBps} onChange={v => patchShared('exitTargetBps', v)} />
              <FieldInput label="最小收口捕捉比例（0.2–1）" value={draft.exitCaptureRatio} onChange={v => patchShared('exitCaptureRatio', v)} />
              <FieldInput label="最长持仓时间（分）" value={draft.maxHoldMinutes} onChange={v => patchShared('maxHoldMinutes', v)} />
              <FieldInput label="Maker 平仓超时（秒）" value={draft.makerUnwindTimeoutSec} onChange={v => patchShared('makerUnwindTimeoutSec', v)} />
              <FieldInput label="结算前强平退出（分）" value={draft.preFundingCloseMin} onChange={v => patchShared('preFundingCloseMin', v)} />
              <FieldInput label="全局双所合计持仓上限（USD）" value={draft.maxTotalNotionalUsd} onChange={v => patchShared('maxTotalNotionalUsd', v)} />
              <FieldInput label="全局同时活跃币种上限（挂单+持仓）" value={draft.maxActiveSymbols} onChange={v => patchShared('maxActiveSymbols', v)} />
              <FieldInput label="单日最大亏损熔断（USD）" value={draft.dailyLossLimitUsd} onChange={v => patchShared('dailyLossLimitUsd', v)} />
              <FieldInput label="连续亏损冷静阈值（笔）" value={draft.maxConsecutiveLosses} onChange={v => patchShared('maxConsecutiveLosses', v)} />
              <FieldInput label="连亏冷静时长（分）" value={draft.lossPauseMinutes} onChange={v => patchShared('lossPauseMinutes', v)} />
              <FieldInput label="单边裸露限额（USD）" value={draft.maxNakedExposureUsd} onChange={v => patchShared('maxNakedExposureUsd', v)} />
              <FieldInput label="单边裸露转人工超时（秒）" value={draft.maxNakedDurationSec} onChange={v => patchShared('maxNakedDurationSec', v)} />
              <FieldInput label="录制保留天数（1–30）" value={draft.shadowRecordingRetentionDays} onChange={v => patchShared('shadowRecordingRetentionDays', v)} />
              <label className="cw-check">
                <input type="checkbox" checked={draft.hedgeMarketFallback} onChange={e => patchShared('hedgeMarketFallback', e.target.checked)} />
                <span>IOC 失败允许市价兜底对冲</span>
              </label>
              <label className="cw-check">
                <input type="checkbox" checked={draft.shadowRecordingEnabled} onChange={e => patchShared('shadowRecordingEnabled', e.target.checked)} />
                <span>开启模拟盘实况行情/事件录制</span>
              </label>
            </div>
            <div className="cw-grid cw-grid-2">
              <FieldInput label="强制白名单（逗号分隔，如 WIF, BONK）" value={draft.allowlistText} onChange={v => patchShared('allowlistText', v)} />
              <FieldInput label="手动黑名单（逗号分隔）" value={draft.denylistText} onChange={v => patchShared('denylistText', v)} />
            </div>
          </fieldset>

          <div className="cw-actions">
            <button
              type="submit"
              className="button primary"
              disabled={!validation.ok || pollStale || write.busy !== null}
              data-save-config
            >
              {write.busy === 'save-config' ? '保存中…' : '保存并应用策略参数'}
            </button>
          </div>
        </form>
      </div>
    </section>

    <AccountCredentialsCard
      setup={setup}
      write={write}
      onChanged={onSetupChanged}
      defaultOpen={autoOpenSetup}
      onConsumedDefaultOpen={onConsumedAutoOpenSetup}
    />
  </div>;
}

function VenueConfigFieldset({
  venue,
  draft,
  onChange,
}: {
  venue: CatchVenueId;
  draft: WickVenueDraft;
  onChange: <K extends keyof WickVenueDraft>(key: K, value: WickVenueDraft[K]) => void;
}) {
  const title = CATCH_VENUE_LABELS[venue];
  return <fieldset className="cw-fieldset" data-venue-config={venue}>
    <legend>{title} 场馆参数与三档梯度</legend>
    <div className="cw-grid">
      <label className="cw-check">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={e => onChange('enabled', e.target.checked)}
          data-config-venue-enabled={venue}
        />
        <span>启用 {title} 接针挂单</span>
      </label>
      <FieldInput label={`${title} 最多选币数`} value={draft.maxSymbols} onChange={v => onChange('maxSymbols', v)} />
      <FieldInput label={`${title} 最小 24h 成交额（USD）`} value={draft.minVol24hUsd} onChange={v => onChange('minVol24hUsd', v)} />
      <FieldInput label={`${title} 最小 ±50bps 深度`} value={draft.minDepth50BpsUsd} onChange={v => onChange('minDepth50BpsUsd', v)} />
      <FieldInput label={`${title} 最大盘口点差（bps）`} value={draft.maxSpreadBps} onChange={v => onChange('maxSpreadBps', v)} />
      <FieldInput label={`${title} 最小 24h 成交笔数`} value={draft.minTrades24h} onChange={v => onChange('minTrades24h', v)} />
      <FieldInput label={`${title} 杠杆（1–20x）`} value={draft.leverage} onChange={v => onChange('leverage', v)} />
      <FieldInput label={`${title} 场所持仓上限（USD）`} value={draft.maxTotalNotionalUsd} onChange={v => onChange('maxTotalNotionalUsd', v)} />
      <FieldInput label={`${title} 同时活跃币种上限（挂单+持仓）`} value={draft.maxActiveSymbols} onChange={v => onChange('maxActiveSymbols', v)} />
      <FieldInput label={`${title} 最低可用保证金比`} value={draft.minFreeMarginRatio} onChange={v => onChange('minFreeMarginRatio', v)} />
      <FieldInput label={`${title} Maker 费率（%，如 0.02）`} value={draft.makerFeeRatePct} onChange={v => onChange('makerFeeRatePct', v)} />
      <FieldInput label={`${title} Taker 费率（%，如 0.05）`} value={draft.takerFeeRatePct} onChange={v => onChange('takerFeeRatePct', v)} />
      <FieldInput label={`${title} A 档最低 50bps 深度`} value={draft.tierAMinDepth50BpsUsd} onChange={v => onChange('tierAMinDepth50BpsUsd', v)} />
      <FieldInput label={`${title} A 档 5k 最大滑点（bps）`} value={draft.tierAMaxSlip5kBps} onChange={v => onChange('tierAMaxSlip5kBps', v)} />
      <FieldInput label={`${title} A 档偏离（bps）`} value={draft.tierABps} onChange={v => onChange('tierABps', v)} />
      <FieldInput label={`${title} A 档单笔额（USD）`} value={draft.tierANotionalUsd} onChange={v => onChange('tierANotionalUsd', v)} />
      <FieldInput label={`${title} A 档单币侧上限`} value={draft.tierAMaxSymbolSideUsd} onChange={v => onChange('tierAMaxSymbolSideUsd', v)} />
      <FieldInput label={`${title} B 档最低 50bps 深度`} value={draft.tierBMinDepth50BpsUsd} onChange={v => onChange('tierBMinDepth50BpsUsd', v)} />
      <FieldInput label={`${title} B 档 2k 最大滑点（bps）`} value={draft.tierBMaxSlip2kBps} onChange={v => onChange('tierBMaxSlip2kBps', v)} />
      <FieldInput label={`${title} B 档偏离（bps）`} value={draft.tierBBps} onChange={v => onChange('tierBBps', v)} />
      <FieldInput label={`${title} B 档单笔额（USD）`} value={draft.tierBNotionalUsd} onChange={v => onChange('tierBNotionalUsd', v)} />
      <FieldInput label={`${title} B 档单币侧上限`} value={draft.tierBMaxSymbolSideUsd} onChange={v => onChange('tierBMaxSymbolSideUsd', v)} />
      <FieldInput label={`${title} C 档最低 50bps 深度`} value={draft.tierCMinDepth50BpsUsd} onChange={v => onChange('tierCMinDepth50BpsUsd', v)} />
      <FieldInput label={`${title} C 档 500u 最大滑点（bps）`} value={draft.tierCMaxSlip500Bps} onChange={v => onChange('tierCMaxSlip500Bps', v)} />
      <FieldInput label={`${title} C 档偏离（bps）`} value={draft.tierCBps} onChange={v => onChange('tierCBps', v)} />
      <FieldInput label={`${title} C 档单笔额（0 禁用）`} value={draft.tierCNotionalUsd} onChange={v => onChange('tierCNotionalUsd', v)} />
      <FieldInput label={`${title} C 档单币侧上限`} value={draft.tierCMaxSymbolSideUsd} onChange={v => onChange('tierCMaxSymbolSideUsd', v)} />
    </div>
  </fieldset>;
}

function FieldInput({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  const inputId = useId();
  return <label className="cw-field" htmlFor={inputId}>
    <span>{label}</span>
    <input id={inputId} type="text" className="cw-input cw-mono" value={value} onChange={e => onChange(e.target.value)} />
  </label>;
}
