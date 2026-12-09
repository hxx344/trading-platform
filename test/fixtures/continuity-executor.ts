// Separate execution process for the control outage test. Only the exchanges receive test inputs. All writes, timers
// and reconciliations run through the production executor and its normal run loop.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createExecutor } from '../../src/executor.ts';
import { runExecutor } from '../../src/runtime.ts';
import { createSimulatedVenues, SIM_BINDINGS } from '../../src/simulation.ts';
import { openStore } from '../../src/store.ts';

const [dir, socketPath, port, executionBuild] = process.argv.slice(2);
const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit } = createSimulatedVenues(Date.now);

const executor = createExecutor({ store, connectors: [binance, bybit], budgets: { callTimeoutMs: 60_000 } });
assert.ok(executor.acquire());
for (const binding of SIM_BINDINGS) executor.registerAccount(binding);

// These counters count arrivals at the matching engines, including duplicate sends the venues would reject.
function exchange() {
  return {
    pid: process.pid,
    arrivals: { lead: binance.arrived.place, hedge: bybit.arrived.place },
    orderIds: [...binance.orders.keys(), ...bybit.orders.keys()],
  };
}
export type ExchangeSnapshot = ReturnType<typeof exchange>;

runExecutor({ executor, store, dir, socketPath, port: Number(port), executionBuild, startedMessage: '模拟执行器',
  views: { status: () => ({ exchange: exchange() }) },
});
process.on('message', message => {
  if (message === 'fill') {
    const [lead] = binance.orders.keys();
    assert.ok(lead);
    binance.fillResting(lead, '1');
  }
});
