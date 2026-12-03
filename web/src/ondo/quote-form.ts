import type { OndoMmConfig, OndoMmSnapshot } from './ondo-mm-types.ts';

const decimalIn = (value: string, min: number, max: number) =>
  /^\d{1,9}(?:\.\d{1,4})?$/.test(value) && Number(value) >= min && Number(value) <= max;

export function quoteConfigRequest(config: OndoMmConfig): { body: { config: OndoMmConfig } } | { error: string } {
  if (!config.wallEnabled || !decimalIn(config.wallUsd, 0.0001, 100_000_000)) return { error: '开仓前方保护量须为 0.0001 至 100000000 USD，最多四位小数。' };
  if (!Number.isInteger(config.maxHoldSec) || config.maxHoldSec < 1 || config.maxHoldSec > 86_400) return { error: '最长持仓时间须为 1 至 86400 秒的整数。' };
  if (!decimalIn(config.maxLossBps, 0.1, 10_000)) return { error: '不利价格变动须为 0.1 至 10000 bps，最多四位小数。' };
  if (!decimalIn(config.exitSlippageBps, 0, 1000)) return { error: 'IOC 滑点限幅须为 0 至 1000 bps，最多四位小数。' };
  return { body: { config } };
}

export function quoteStartRequest(mode: OndoMmConfig['mode'], revision: number, confirmedRevision: number | null, adoptPositions: boolean) {
  if (mode === 'observe') return { revision };
  if (confirmedRevision !== revision) return null;
  return { revision, confirmLive: true, confirmAccountWide: true, adoptPositions };
}

export const MAX_OBSERVE_MARKETS = 20;
export type ObserveStartRequest = { revision: number; observeMarkets: string[] };
/** The selection is an override for this public session only; the server also checks mode and revision. */
export function observeStartRequest(mode: OndoMmConfig['mode'], revision: number, markets: readonly string[]): ObserveStartRequest | null {
  if (mode !== 'observe' || !markets.length || markets.length > MAX_OBSERVE_MARKETS || new Set(markets).size !== markets.length) return null;
  if (markets.some(market => !/^[A-Z0-9]{1,16}-USD\.P$/.test(market))) return null;
  return { revision, observeMarkets: [...markets] };
}

export type OndoStopRequest = { sessionId: string; live: boolean };
export function quoteStopRequest(snapshot: Pick<OndoMmSnapshot, 'phase' | 'sessionId' | 'live'> | null): OndoStopRequest | null {
  if (!snapshot || snapshot.phase === 'stopped' || !snapshot.sessionId) return null;
  return { sessionId: snapshot.sessionId, live: snapshot.live };
}

export function isOndoStateSnapshot(value: unknown): value is OndoMmSnapshot {
  const data = value as Partial<OndoMmSnapshot> | null;
  const config = data?.config, credentials = data?.credentials;
  const configTextFields = ['orderUsd', 'targetBps', 'minBps', 'maxBps', 'wallUsd', 'maxPositionUsd', 'maxTotalUsd', 'maxLossBps', 'exitSlippageBps'] as const;
  return data?.schema === 1 && typeof data.live === 'boolean' && typeof data.paused === 'boolean'
    && (data.phase === 'stopped' ? !data.live && data.sessionId === null
      : (data.phase === 'running' || data.phase === 'stopping') && typeof data.sessionId === 'string' && data.sessionId.length > 0)
    && Number.isInteger(data.revision) && Number.isFinite(data.serverNow)
    && (config?.mode === 'observe' || config?.mode === 'live') && Array.isArray(config.markets)
    && config.markets.every(market => typeof market === 'string') && configTextFields.every(field => typeof config[field] === 'string')
    && typeof config.wallEnabled === 'boolean' && Number.isFinite(config.dwellMs) && Number.isFinite(config.rps) && Number.isFinite(config.maxHoldSec)
    && (config.exitMode === 'makerThenIoc' || config.exitMode === 'makerThenManual')
    && typeof credentials?.configured === 'boolean' && (credentials.hint === null || typeof credentials.hint === 'string')
    && (credentials.error === null || typeof credentials.error === 'string')
    && Array.isArray(data.markets) && data.markets.every(market => typeof market?.market === 'string' && !!market.buy && !!market.sell)
    && Array.isArray(data.leftPositions) && data.leftPositions.every(position => typeof position?.market === 'string' && typeof position.position === 'string')
    && Array.isArray(data.events) && data.events.every(event => typeof event?.at === 'string' && typeof event.text === 'string')
    && (data.observation === null || Array.isArray(data.observation?.rows)) && (data.latency == null || Array.isArray(data.latency.markets));
}

export const ACCOUNT_WIDE_CONFIRMATION = '我使用专用永续账户。账户任一市场已有外部挂单时拒绝启动。交易所连续 30 秒收不到本服务的心跳，将撤销这个账户的全部永续挂单。';

export function exitSummary(config: OndoMmConfig) {
  const trigger = `先挂只减仓 Maker 单。持仓满 ${config.maxHoldSec} 秒，或价格相对入场不利移动 ${config.maxLossBps} bps 时，`;
  return trigger + (config.exitMode === 'makerThenIoc'
    ? `改用只减仓限价 IOC，滑点限幅 ${config.exitSlippageBps} bps，可能吃单并产生 Taker 手续费。`
    : '撤掉平仓挂单，余仓交由人工处理。');
}
