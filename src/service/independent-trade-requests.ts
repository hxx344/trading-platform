import { apyxTradeRequests } from '../apyx/http.ts';
import { asterUnwindTradeRequests } from '../aster/module-http.ts';
import { asterWickTradeRequests } from '../aster-wick/http.ts';
import { crossexTradeRequests } from '../crossex/module-http.ts';
import { mevTradeRequests } from '../mev/http.ts';
import { ondoTradeRequests } from '../ondo/module-http.ts';
import { optionsTradeRequests } from '../options/module-http.ts';
import type { TradeRequestStatusReaders } from '../trade-request.ts';

interface IndependentTradeViews {
  unwind?: Parameters<typeof asterUnwindTradeRequests>[0];
  asterWick?: Parameters<typeof asterWickTradeRequests>[0];
  apyx?: Parameters<typeof apyxTradeRequests>[0];
  apyxFlashLoop?: Parameters<typeof apyxTradeRequests>[1];
  options?: Parameters<typeof optionsTradeRequests>[0];
  crossex?: Parameters<typeof crossexTradeRequests>[0];
  ondo?: Parameters<typeof ondoTradeRequests>[0];
  mev?: Parameters<typeof mevTradeRequests>[0];
}

export function independentTradeRequestReaders(views: IndependentTradeViews): TradeRequestStatusReaders {
  return {
    'aster-gtx': asterUnwindTradeRequests(views.unwind),
    'aster-wick': asterWickTradeRequests(views.asterWick),
    apyx: apyxTradeRequests(views.apyx, views.apyxFlashLoop),
    options: optionsTradeRequests(views.options),
    crossex: crossexTradeRequests(views.crossex),
    ondo: ondoTradeRequests(views.ondo),
    mev: mevTradeRequests(views.mev),
  };
}
