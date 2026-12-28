import { isExecutionRequestId, isObject, UUID, type Venue } from '../../../src/contracts.ts';
import { tradeRequestIdForDomain } from '../../../src/trade-request.ts';
import { decimal, units } from '../../../src/decimal.ts';
import { nativeMakerLeadIsShort, parseNativeTicket, type NativeTicket } from '../../../src/native-contracts.ts';
import { newRequestId } from '../shared/request-ids.ts';

export interface NativeCommand { kind: 'manual' | 'auto'; previewId: string; requestId: string }
export type NativeRecord = NativeCommand | 'invalid' | 'unavailable' | null;
type StorageAccess = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const validId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
export const isNativeCommand = (value: NativeRecord): value is NativeCommand => value !== null && typeof value === 'object';
const sameCommand = (a: NativeCommand, b: NativeCommand) => a.requestId === b.requestId && a.kind === b.kind && a.previewId === b.previewId;
export const storageUnavailable = '无法保存请求编号，委托尚未发送。请允许本站使用会话存储后再确认。';

/** One slot for every native pair in this tab. The server supplies account and preview details after checking the login. */
export function nativeCommandStore(pathname: string, storage: () => StorageAccess, makeId = newRequestId) {
  const key = 'trading-platform:native-spread:confirm:v1:' + pathname;
  function read(): NativeRecord {
    let raw: string | null;
    try { raw = storage().getItem(key); } catch { return 'unavailable'; }
    if (raw === null) return null;
    try {
      const value: unknown = JSON.parse(raw);
      if (isObject(value) && (value.kind === 'manual' || value.kind === 'auto') && validId(value.previewId) && isExecutionRequestId(value.requestId)) {
        return { kind: value.kind, previewId: value.previewId, requestId: value.requestId };
      }
    } catch { /* Keep a damaged record until the user checks the trading accounts. */ }
    return 'invalid';
  }
  return {
    read,
    begin(kind: NativeCommand['kind'], previewId: string, retry: NativeCommand | null): NativeCommand {
      if (!validId(previewId)) throw new Error('预览编号无效，请重新预览。');
      const current = read();
      if (current === 'unavailable') throw new Error(storageUnavailable);
      if (retry && (retry.kind !== kind || retry.previewId !== previewId)) throw new Error('原请求与当前预览不匹配，请先核对。');
      if (retry && isNativeCommand(current) && sameCommand(current, retry)) return current;
      if (current !== null) throw new Error('上次确认记录已变化，请先核对原请求。');
      const command = { kind, previewId, requestId: retry?.requestId ?? tradeRequestIdForDomain('execution', makeId()) };
      try {
        storage().setItem(key, JSON.stringify(command));
        const saved = read();
        if (!isNativeCommand(saved) || !sameCommand(command, saved)) throw new Error();
      } catch { throw new Error(storageUnavailable); }
      return command;
    },
    /** An old response or an earlier dialog cannot clear a later confirmation. */
    clear(expected: NativeCommand | 'invalid'): void {
      const current = read();
      if (current === null) return;
      if (expected === 'invalid' ? current !== 'invalid' : !isNativeCommand(current) || !sameCommand(current, expected)) {
        throw new Error('本地确认记录已变化，请重新核对。');
      }
      try { storage().removeItem(key); } catch { throw new Error('无法清除本地确认记录，请恢复会话存储后再核对。'); }
    },
  };
}

interface PreviewLeg {
  tif?: 'fok' | 'ioc' | 'gtx';
  side: 'long' | 'short';
  venue: Venue; orderSide: 'buy' | 'sell'; quantity: string; reduceOnly: boolean; accountId: string;
  priceBound: string; instrument: { contractSize: string }; quote: { bid: string; ask: string; receivedAt: number };
}
export interface NativePreview { id: string; expiresAt: number; notional: string; intent: { native: NativeTicket }; legs: [PreviewLeg, PreviewLeg] }

export function nativePreview(raw: unknown): NativePreview {
  const invalid = () => new Error('双腿预览资料不完整，请重新核对。');
  if (!isObject(raw) || !validId(raw.id) || typeof raw.expiresAt !== 'number' || !Number.isSafeInteger(raw.expiresAt)
    || !isObject(raw.intent) || !Array.isArray(raw.legs) || raw.legs.length !== 2) throw invalid();
  const ticket = parseNativeTicket(raw.intent.native);
  const shortLead = nativeMakerLeadIsShort(ticket);
  const readLeg = (leg: unknown, venue: Venue, side: 'long' | 'short', isLead: boolean): PreviewLeg => {
    const buy = (side === 'long') === (ticket.action === 'open');
    if (!isObject(leg) || leg.venue !== venue || leg.symbol !== ticket.symbol || leg.side !== side
      || leg.orderSide !== (buy ? 'buy' : 'sell') || leg.reduceOnly !== (ticket.action === 'close')
      || typeof leg.accountId !== 'string' || !isObject(leg.instrument) || !isObject(leg.quote)
      || typeof leg.quote.receivedAt !== 'number' || !Number.isSafeInteger(leg.quote.receivedAt)) throw invalid();
    const quantity = decimal(leg.quantity, 'positive'), contractSize = decimal(leg.instrument.contractSize, 'positive');
    if (ticket.increase && (units(quantity) * units(contractSize) !== units(ticket.quantity) * units('1')
      || units(decimal(leg.baseline, 'positive')) * units(contractSize) !== units(ticket.increase.held) * units('1'))) {
      throw new Error('加仓预览的原仓或新增数量与配对不一致，请重新带入。');
    }
    if (ticket.automation?.timed && units(quantity) * units(contractSize) !== units(ticket.quantity) * units('1')) {
      throw new Error('分时首批合约数量与每腿基础币数量不一致，请重新预览。');
    }
    const policy = leg.nativeLead;
    if (policy !== undefined && (!isLead || !isObject(policy) || (policy.tif !== 'ioc' && policy.tif !== 'fok' && policy.tif !== 'gtx'))) throw invalid();
    if (isLead && ticket.firstLegMaker && (!isObject(policy) || policy.tif !== 'gtx')) throw invalid();
    if (!ticket.firstLegMaker && isObject(policy) && policy.tif === 'gtx') throw invalid();
    return { ...(isObject(policy) ? { tif: policy.tif as 'ioc' | 'fok' | 'gtx' } : {}), side, venue, orderSide: buy ? 'buy' : 'sell', reduceOnly: ticket.action === 'close', quantity, accountId: leg.accountId,
      priceBound: decimal(leg.priceBound, 'positive'), instrument: { contractSize },
      quote: { bid: decimal(leg.quote.bid, 'positive'), ask: decimal(leg.quote.ask, 'positive'), receivedAt: leg.quote.receivedAt } };
  };
  const legs: [PreviewLeg, PreviewLeg] = shortLead
    ? [readLeg(raw.legs[0], ticket.shortVenue, 'short', true), readLeg(raw.legs[1], ticket.longVenue, 'long', false)]
    : [readLeg(raw.legs[0], ticket.longVenue, 'long', true), readLeg(raw.legs[1], ticket.shortVenue, 'short', false)];
  return { id: raw.id, expiresAt: raw.expiresAt, notional: decimal(raw.notional, 'positive'), intent: { native: ticket }, legs };
}

export function nativeAcceptedId(command: NativeCommand, id: unknown): string {
  if (!validId(id) || (command.kind === 'auto' && id !== command.previewId)) throw new Error('受理应答缺少匹配的编号。');
  return id;
}
export type NativeResolution = { state: 'accepted'; id: string } | { state: 'available'; preview: NativePreview } | { state: 'expired' | 'unknown' };
export function nativeResolution(command: NativeCommand, answer: unknown): NativeResolution {
  if (isObject(answer)) {
    if (answer.state === 'accepted') return { state: 'accepted', id: nativeAcceptedId(command, answer.id) };
    if (answer.state === 'expired' || answer.state === 'unknown') return { state: answer.state };
    if (answer.state === 'available') {
      const preview = nativePreview(answer.preview);
      if (preview.id === command.previewId && !!preview.intent.native.automation === (command.kind === 'auto')) return { state: 'available', preview };
    }
  }
  throw new Error('原请求的核对结果不完整，请再次查询。');
}
