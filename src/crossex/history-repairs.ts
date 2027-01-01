import Decimal from '../vendor/decimal.mjs';
import { sameCumulative } from './evidence-facts.ts';
import type { ExecutionRecord } from './ledger.ts';
import { intentSymbol, legacyKoruSymbol } from './pair.ts';
import { isMarketOrder, type Order } from './types.ts';

const D = Decimal.clone({ precision: 64 });
const first = /^koru-[mrf]-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/;
const hedge = /^koru-[ih]-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})-[0-9a-f]{16}$/;
const balance = /^koru-b[rh]-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function sameExecution(local: Order, row: Order | null | undefined) {
  return row && row.terminal && local.terminal && local.id && local.id === row.id &&
    local.venue === row.venue && intentSymbol(local) === intentSymbol(row) &&
    local.side === row.side && local.reduceOnly === row.reduceOnly &&
    (local.tif ?? 'FOK') === (row.tif ?? 'FOK') && isMarketOrder(local) === isMarketOrder(row) &&
    local.qty === row.qty && local.filled === row.filled && local.price === row.price &&
    local.status === row.status && local.average && sameCumulative(local, row);
}

// Legacy balance orders have their own UUID. Only the settlement sequence of the
// same job can link them to a batch. Never add ledger rows to an account history.
export function historyRepairBatches(
  executions: readonly Pick<ExecutionRecord, 'jobId' | 'order'>[],
  orders: readonly Order[],
): Record<string, string> {
  const links: Record<string, string> = {};
  if (!orders.some(o => balance.test(o.text))) return links;
  const byText = new Map<string, Order | null>();
  for (const row of orders) byText.set(row.text, byText.has(row.text) ? null : row);

  let job: string | null = null;
  let batch: string | undefined;
  let group: Order[] = [];
  let ambiguous = false;
  function finish() {
    // IOC settlement can precede the Maker terminal report. Account for the
    // whole original batch, including every positive partial hedge, exactly once.
    const rows = group;
    group = [];
    if (!batch || !rows.length || ambiguous) return;
    const gates = rows.filter(o => first.test(o.text));
    // A retained window may start with only the hedge of an older batch.
    // It cannot supply a Gate fill for any later repair.
    if (!gates.length) return;
    const gate = gates[0];
    const others = rows.filter(o => o !== gate);
    const repairs = others.filter(o => balance.test(o.text));
    if (gates.length !== 1 || gate.venue !== 'GATE' ||
        others.some(o => o.venue === 'GATE') ||
        !others.reduce((sum, o) => sum.plus(o.filled), new D(0)).eq(gate.filled)) {
      ambiguous = true;
      return;
    }
    if (!repairs.length || intentSymbol(gate) !== legacyKoruSymbol('GATE') ||
        gate.side !== (gate.reduceOnly ? 'SELL' : 'BUY') ||
        rows.some(o => !sameExecution(o, byText.get(o.text))) ||
        others.some(o => (o.venue !== 'BINANCE' && o.venue !== 'OKX') || o.venue !== others[0].venue ||
          intentSymbol(o) !== legacyKoruSymbol(o.venue) || o.side === gate.side || o.reduceOnly !== gate.reduceOnly) ||
        repairs.some(o => !o.text.startsWith(gate.reduceOnly ? 'koru-br-' : 'koru-bh-') ||
          (o.tif ?? 'FOK') !== 'FOK' || isMarketOrder(o) || o.filled !== o.qty)) return;
    // Include the original references so the matcher can check every fill and
    // live order in this batch, including those without an exchange order ID.
    for (const order of rows) links[order.text] = batch;
  }

  for (const { jobId, order } of executions) {
    if (jobId !== job) {
      finish();
      job = jobId;
      batch = undefined;
      ambiguous = false;
    }
    if (!job || ambiguous || order.filled === '0') continue;
    if (!order.terminal || !/^\d+(?:\.\d+)?$/.test(order.filled) || !new D(order.filled).gt(0)) {
      ambiguous = true;
      continue;
    }
    const id = first.exec(order.text)?.[1] ?? hedge.exec(order.text)?.[1];
    if (id && id !== batch) {
      finish();
      batch = id;
    } else if (!id && (!balance.test(order.text) || order.venue === 'GATE')) {
      // A same-leg reversal or unrelated operation ends this candidate.
      group = [];
      batch = undefined;
      continue;
    }
    if (batch) {
      if (balance.test(order.text) && !group.some(o => first.test(o.text))) ambiguous = true;
      group.push(order);
    }
  }
  finish();
  return links;
}
