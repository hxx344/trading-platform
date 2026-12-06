import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { openLeadStore } from '../src/varlighter/lead-store.ts';
import { LEAD_REF_SOURCES, readLeadWatcherConfig } from '../src/varlighter/lead.ts';
import { TICK_SEQ, openTickStore, TICK_RETENTION_DAYS } from '../src/varlighter/tick-store.ts';

export const symbols = ['NVDA', 'TSLA', 'MSFT'];
export const day = 86_400_000, scalpKey = 'binance:NVDAUSDT|entropy:NVDA', denseRows = 18_000;
export function seedRecording(file, at) {
  const db = openTickStore(file);
  try {
    const cutoff = at - TICK_RETENTION_DAYS * day;
    db.appendTicks([[ 'edge', (cutoff - 1) * TICK_SEQ, 90, 91 ], ['edge', cutoff * TICK_SEQ, 100, 101]]);
    for (const leg of ['binance:NVDAUSDT', 'entropy:NVDA']) {
      const rows = Array.from({ length: denseRows }, (_, i) => {
        // 同毫秒两笔不同价格/序号，跨 72 小时。导出每一行可由 i 直接复算。
        const t = at - 3 * day + Math.floor(i / 2) * 28_800;
        return [leg, t * TICK_SEQ + i % 2, 100 + i / 1e6, 100.02 + i / 1e6, 2.3456, 5.4321, t - 2];
      });
      assert.equal(db.appendTicks(rows), denseRows);
    }
  } finally { db.close(); }
}
export function seedLead(file, at, firstMaintenance) {
  const db = openLeadStore(file);
  try {
    for (const s of symbols) {
      const leads = { binance_perp: s + 'USDT', binance_spot: s + 'USDT', binance_equity: s, hl_xyz: 'xyz:' + s, coinbase_spot: s + '-USD', okx_perp: s + '-USDT-SWAP', bybit_perp: s + 'USDT' };
      assert.equal(Object.keys(leads).length, LEAD_REF_SOURCES.length);
      db.upsertWatcher(readLeadWatcherConfig({ symbol: s, leads, targets: { lighter: s }, cooldownMs: 500 }), true, at);
    }
    // 用独立标识核对清理条件，避免和采集线程合计。
    db.flushBatch([], [-1, 0].map((offset, i) => ({ symbol: 'EDGE', runId: 0, gridIdx: i, segId: 0,
      source: 'binance_perp', at: firstMaintenance - 7 * day + offset, mid: 100 + i })));
  } finally { db.close(); }
}
export function startWire(data, startAt) {
  const worker = new Worker(new URL('./dex-bench-wire.mjs', import.meta.url), { workerData: { ...data, startAt, symbols }, env: {}, execArgv: [] });
  let id = 0, readyDone, readyFail, exited = false;
  const pending = new Map();
  const ready = new Promise((resolve, reject) => { readyDone = resolve; readyFail = reject; });
  worker.on('error', e => { readyFail(e); for (const p of pending.values()) p.reject(e); pending.clear(); });
  worker.on('message', msg => {
    if (msg.type === 'ready') return readyDone();
    if (!['bench', 'rpc'].includes(msg.type)) return;
    const hit = pending.get(msg.id);
    if (!hit) return;
    pending.delete(msg.id);
    if (msg.ok === false) hit.reject(Error(msg.error.message)); else hit.resolve(msg.result);
  });
  worker.on('exit', code => {
    exited = true;
    readyFail(Error('Worker 在就绪前退出 ' + code));
    for (const p of pending.values()) p.reject(Error('Worker 已退出 ' + code));
    pending.clear();
  });
  function call(msg) {
    if (exited) throw Error('Worker 已退出');
    const seq = ++id;
    return new Promise((resolve, reject) => {
      pending.set(seq, { resolve, reject });
      worker.postMessage({ ...msg, id: seq });
    });
  }
  async function resources() {
    const [cpu, heap] = await Promise.all([worker.cpuUsage(), worker.getHeapStatistics()]);
    return { cpuMs: (cpu.user + cpu.system) / 1000, heapMiB: heap.used_heap_size / 2 ** 20, loop: worker.performance.eventLoopUtilization() };
  }
  return { worker, ready, call, resources, pulse: (at, step) => call({ type: 'pulse', at, step }), rpc: (method, ...args) => call({ type: 'rpc', method, args }) };
}
