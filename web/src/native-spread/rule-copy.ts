import type { NativeTicket } from '../../../src/native-contracts.ts';
import { blankLevel, type NativeForm } from './native-spread-form.ts';

// Copy user inputs only. A copied increase needs a fresh position selection.
export function copyRule(ticket: NativeTicket): NativeForm {
  const a = ticket.automation;
  if (!a || ticket.increase) throw new Error('请从已核对的持仓重新带入加仓');
  const { symbol, longVenue, shortVenue } = ticket;
  const base = { symbol, longVenue, shortVenue, quantity: '', slippage: String(ticket.slippageBps),
    open: '', close: '', budget: '', rounds: '1' };
  if (a.timed) return { ...base, mode: ticket.action,
    ...(ticket.firstLegMaker ? { firstLegMaker: true, makerLeadSide: ticket.makerLeadSide } : {}),
    timed: { totalQuantity: a.timed.totalQuantity, maxQuantity: a.timed.maxQuantity,
      spreadPercent: a.timed.spreadPercent, intervalSec: String(a.timed.intervalSec), maxLegUsdt: a.timed.maxLegUsdt ?? '' } };
  const { ladder, funding } = a;
  const asInput = (value?: number) => value == null ? '' : String(value);
  return { ...base, mode: 'auto', quantity: ladder ? '' : ticket.quantity, open: a.openPercent, close: a.closePercent,
    budget: a.maxLegUsdt, openStrategy: a.openStrategy, firstLegMaker: ticket.firstLegMaker, makerLeadSide: ticket.makerLeadSide,
    sizingMode: ladder ? 'ladder' : 'fixed',
    ...(ladder && { ladder: { levels: ladder.levels.map(({ openPercent, closePercent, targetUsdt }) =>
      ({ ...blankLevel(), openPercent, closePercent, targetUsdt })), minOrderUsdt: ladder.minOrderUsdt,
      maxOrderUsdt: ladder.maxOrderUsdt, repeat: false } }),
    ...(funding && { funding: { openAnnPct: String(funding.openAnnPct), closeAnnPct: String(funding.closeAnnPct),
      exitSpreadCapPercent: funding.exitSpreadCapPercent, maxPaybackHours: asInput(funding.maxPaybackHours),
      roundTripFeeBps: asInput(funding.roundTripFeeBps), negativeExitPeriods: asInput(funding.negativeExitPeriods),
      settlementFreeze: funding.settlementFreeze } }),
  };
}
