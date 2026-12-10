import { apyxTradeRequests } from '../apyx/http.ts';
import { asterWickTradeRequests } from '../aster-wick/http.ts';
import { exdivArbTradeRequests } from '../exdiv-arb/http.ts';
import { mevTradeRequests } from '../mev/http.ts';
import { optionsTradeRequests } from '../options/module-http.ts';
import type { TradeRequestStatusReaders } from '../trade-request.ts';

interface IndependentTradeViews {
  asterWick?: Parameters<typeof asterWickTradeRequests>[0];
  apyx?: Parameters<typeof apyxTradeRequests>[0];
  apyxFlashLoop?: Parameters<typeof apyxTradeRequests>[1];
  options?: Parameters<typeof optionsTradeRequests>[0];
  mev?: Parameters<typeof mevTradeRequests>[0];
  exdivArb?: Parameters<typeof exdivArbTradeRequests>[0];
}

export function independentTradeRequestReaders(views: IndependentTradeViews): TradeRequestStatusReaders {
  return {
    'aster-wick': asterWickTradeRequests(views.asterWick),
    apyx: apyxTradeRequests(views.apyx, views.apyxFlashLoop),
    options: optionsTradeRequests(views.options),
    mev: mevTradeRequests(views.mev),
    'exdiv-arb': exdivArbTradeRequests(views.exdivArb),
  };
}
