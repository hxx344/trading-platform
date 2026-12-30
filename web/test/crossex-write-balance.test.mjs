import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orderCommands } from '../src/crossex/order-commands.ts';
import { PAIR_PRESETS } from '../../src/crossex/pair.ts';

test('CX-POS-BALANCE 只减与补齐在弹窗前后均核验预览持仓身份', async () => {
  const now = 10000;
  const positions = { GATE: '10', BINANCE: '0', OKX: '0' };
  const original = { uid: '31415', at: now, openOrders: [], positions, positionVersion: 'original' };
  const preview = { account: original, previewId: 'old', revision: 9, expiresAt: now + 5000,
    venue: 'GATE', side: 'SELL', shortVenue: 'BINANCE', qty: '10', residualQty: '10', residualSide: 'long', tif: 'FOK' };
  for (const strategy of ['reduce', 'hedge']) {
    const bp = { ...preview, strategy, reduceOnly: strategy === 'reduce',
      ...(strategy === 'hedge' && { venue: 'BINANCE', side: 'SELL' }) };
    for (const stage of ['before', 'during']) {
      for (const positionVersion of ['original', 'reopened', undefined]) {
        const changed = { ...original, positionVersion };
        const account = stage === 'before' ? changed : original;
        const state = { configured: true, revision: 9, account, owned: positions, bindingVersion: 'binding',
          job: { status: 'paused', plan: { short: 'BINANCE' } } };
        const serverNow = () => now;
        const latest = { current: { state, balancePreview: bp, serverNow } };
        let confirms = 0;
        const writes = [];
        const commands = orderCommands({
          state, latest, account, liveBalancePreview: bp, activePair: PAIR_PRESETS[0], serverNow, perform: fn => fn(),
          setBalancePreview() {}, dialog: { async confirm() {
            confirms++;
            latest.current.state = { ...state, account: changed };
            return true;
          } },
          write(...args) { writes.push(args); },
        });
        if (positionVersion === 'original') {
          await commands.executeBalance();
          assert.deepEqual(writes, [['balance', { previewId: 'old' }]]);
        } else {
          await assert.rejects(commands.executeBalance(), /重新预览/);
          assert.equal(confirms, stage === 'before' ? 0 : 1);
          assert.deepEqual(writes, []);
        }
      }
    }
  }
});
