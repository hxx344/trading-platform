import type { SocketLike } from '../src/varlighter/feeds.ts';
import type { Sample } from '../src/varlighter/model.ts';

export function sampleAt(symbol: string, t: number, i: number): Sample {
  const a = 100 + 0.03 * Math.sin(i / 7);
  return { symbol, t, receivedAt: t, ratio: 1, regime: 'all', captureKind: 'decision', decisionAt: t,
    aAt: t, aMark: a, aIndex: null, aFunding: 0, aBid0: a - .01, aAsk0: a + .01, aBid1k: a - .01, aAsk1k: a + .01,
    bAt: t, bMark: 100, bIndex: null, bFunding: 0, bBid0: 99.99, bAsk0: 100.01, bBid1k: 99.99, bAsk1k: 100.01,
    aBid100k: null, aAsk100k: null, bBid100k: null, bAsk100k: null,
    aBidRx: null, aAskRx: null, bBidRx: null, bAskRx: null, aBidTk: null, aAskTk: null, bBidTk: null, bAskTk: null,
    aTkAt: null, bTkAt: null, aRxAt: t, bRxAt: t, aTkQty: null, bTkQty: null, aTkReceivedAt: null, bTkReceivedAt: null };
}
export class Socket implements SocketLike {
  readyState = 0;
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  send() {}
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  push(data: string) { this.onmessage?.({ data }); }
}
