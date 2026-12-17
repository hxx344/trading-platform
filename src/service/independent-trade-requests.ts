import { apyxTradeRequests } from '../apyx/http.ts';
import { cexWickTradeRequests } from '../cex-wick/http.ts';
import { crossExTradeRequests } from '../crossex/module.ts';
import { exdivArbTradeRequests } from '../exdiv-arb/http.ts';
import { mevTradeRequests } from '../mev/http.ts';
import { optionsTradeRequests } from '../options/module-http.ts';
import type { TradeRequestStatusReaders } from '../trade-request.ts';

interface IndependentTradeViews {
  crossEx?: Parameters<typeof crossExTradeRequests>[0];
  cexWick?: Parameters<typeof cexWickTradeRequests>[0];
  apyx?: Parameters<typeof apyxTradeRequests>[0];
  apyxFlashLoop?: Parameters<typeof apyxTradeRequests>[1];
  options?: Parameters<typeof optionsTradeRequests>[0];
  mev?: Parameters<typeof mevTradeRequests>[0];
  exdivArb?: Parameters<typeof exdivArbTradeRequests>[0];
}

export function independentTradeRequestReaders(views: IndependentTradeViews): TradeRequestStatusReaders {
  return {
    crossex: crossExTradeRequests(views.crossEx),
    'cex-wick': cexWickTradeRequests(views.cexWick),
    apyx: apyxTradeRequests(views.apyx, views.apyxFlashLoop),
    options: optionsTradeRequests(views.options),
    mev: mevTradeRequests(views.mev),
    'exdiv-arb': exdivArbTradeRequests(views.exdivArb),
  };
}
