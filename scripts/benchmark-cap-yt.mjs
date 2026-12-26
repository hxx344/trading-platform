// Offline comparison. Run this same file in each checkout. No account, credentials or live requests.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import * as cap from '../src/asset/cap-history.ts';
import { openAssetDb } from '../src/asset/db.ts';
import { accountHistory, historyGeneration } from '../src/asset/history-cache.ts';
import { position } from '../src/asset/positions-values.ts';
import { CAP_YT_CAMPAIGN } from '../src/cap-yt/contracts.ts';

const start = CAP_YT_CAMPAIGN.startMs, minute = 60_000, day = 1440 * minute;
const latency = 30;
async function bench(bnb) {
  const db = openAssetDb(':memory:');
  try {
    let clock = start + 30 * day;
    const gen = historyGeneration(() => db, 'binance', 'fixture');
    await gen.verify(async () => {});
    const scope = 'um';
    const ledger = id => accountHistory(() => db, 'binance', 'fixture', id, () => true, gen);
    const history = ledger(scope), other = ledger('pm-um');
    const positions = [{ ...position('CAPUSDT', 'short', '438', 'CAP'), pnlCurrency: 'USDT', entryPrice: '0.1' }];
    const trades = Array.from({ length: 438 }, (_, i) => ({ id: i + 1, symbol: 'CAPUSDT', positionSide: 'SHORT',
      side: 'SELL', time: start + Math.floor(i * 240 / 438) * minute, price: '0.1', qty: '1', realizedPnl: '0',
      commissionAsset: bnb ? 'BNB' : 'USDT', commission: bnb ? '0.000001' : '0.001' }));
    const cash = Array.from({ length: 98 }, (_, i) => ({ tranId: i + 1, symbol: 'CAPUSDT', incomeType: 'FUNDING_FEE',
      income: '1', asset: 'USDT', time: start + i * 7 * 60 * minute + 1 }));
    let priv = 0, pub = 0, rounds = 0;
    const ctx = { now: () => clock, get: async (path, params) => {
      priv++;
      await delay(latency);
      const rows = path.endsWith('income') ? cash : trades;
      return rows.filter(x => x.time >= Number(params.startTime) && x.time <= Number(params.endTime ?? clock));
    } };
    function service() {
      const proof = new cap.CapCashEvidence();
      const prices = cap.createBnbPriceReader(async input => {
        pub++;
        await delay(latency);
        const params = new URL(input).searchParams;
        const t = Number(params.get('startTime'));
        return Response.json(Array.from({ length: Number(params.get('limit')) }, (_, i) => [t + i * minute, '1000']));
      });
      return async () => {
        const hit = cap.restoreCapCash?.(history, other, positions, clock, proof, scope);
        if (hit) return hit;
        for (;;) {
          if (++rounds > 50) throw new Error('benchmark did not finish');
          try {
            return await cap.readCapCash(ctx, scope, positions, clock, history, prices(new AbortController().signal), { proof, other });
          } catch (e) {
            if (!/正在回补 BNB/.test(e.message)) throw e;
          }
        }
      };
    }
    let read = service();
    for (const phase of ['cold', 'reopen', 'incremental']) {
      if (phase === 'reopen') { read = service(); clock += 10_000; }
      if (phase === 'incremental') {
        clock += 60_000;
        cash.push({ ...cash[0], time: clock - 10_000, tranId: 9999 });
      }
      priv = pub = rounds = 0;
      const begin = performance.now();
      const value = await read();
      const ms = +(performance.now() - begin).toFixed(2);
      assert.equal(value.netUsd, phase === 'incremental' ? 98.562 : 97.562);
      assert.equal(value.trades, 438);
      console.log(JSON.stringify({ currency: bnb ? 'BNB' : 'USDT', phase, ms, priv, pub, rounds, net: value.netUsd }));
    }
  } finally { db.close(); }
}
await bench(false);
await bench(true);
