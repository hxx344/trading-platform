// ASTER 配对双边拆单（docs/aster-unwind.md）历史任务与逐笔委托的本地替身预览：零外网、零真实密钥。
// 预置两条已结束任务（其一 56 笔委托、含一笔缺均价成交；其二逐笔合计与任务汇总不一致），看「历史拆单记录」的逐笔展开与翻页。
// 拆单交易接口全部拒绝，不能在本预览里启动新任务。
//   pnpm build:web; node scripts/dev-aster-unwind.ts [--port 4741]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { asterLedgerHttp, asterUnwindHttp, asterUnwindTradeRequests } from '../src/aster/module-http.ts';
import { createAsterUnwind, type UnwindTrading } from '../src/aster/unwind.ts';
import { openUnwindStore, type UnwindOrderRecord, type UnwindTaskRecord } from '../src/aster/unwind-store.ts';
import type { UnwindLeg } from '../src/aster/unwind-contracts.ts';
import { add, mul } from '../src/decimal.ts';
import { createExecutor } from '../src/executor.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { nativeSpreadHttp } from '../src/native-spread/module-http.ts';
import { runExecutor } from '../src/runtime.ts';
import { asterPageState } from '../src/service/aster-page.ts';
import { asterLedgerExecution, nativeSpreadExecution } from '../src/service/executor-capabilities.ts';
import { createSimulatedVenues, SIM_BINDINGS, SIM_TRANSFER_PAIR } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4741' } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-aster-unwind-'));
const now = Date.now();

const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit, aster, asterTrading } = createSimulatedVenues(Date.now);
const service = createExecutor({ store, connectors: [binance, bybit], transfers: aster, adl: asterTrading, positions: asterTrading });
if (!service.acquire()) throw new Error('写入租约被占用');
for (const binding of SIM_BINDINGS) service.registerAccount(binding);
service.registerTransferPair(SIM_TRANSFER_PAIR);

const refuse = async (): Promise<never> => { throw new Error('预览不连接 ASTER 交易接口'); };
const trading: UnwindTrading = {
  positions: refuse, limitRule: refuse, depth: refuse, openOrdersFor: refuse, placeLimit: refuse, queryOrder: refuse, cancelOrder: refuse,
  subscribeOrders: () => () => undefined,
};

const { long: LONG, short: SHORT } = SIM_TRANSFER_PAIR;
const PRICE: Record<UnwindLeg, string> = { sellLong: '60010.5', buyShort: '59990.2' };

function order(taskId: string, seq: number, leg: UnwindLeg, at: number, opts: { qty?: string; filled?: string; avg?: string | null; state?: UnwindOrderRecord['state']; note?: string | null } = {}): UnwindOrderRecord {
  const filled = opts.filled ?? '0';
  return {
    clientOrderId: `unw-demo-${taskId.slice(-4)}-${String(seq).padStart(3, '0')}`, taskId, leg,
    accountId: leg === 'sellLong' ? LONG : SHORT, symbol: 'BTCUSDT', side: leg === 'sellLong' ? 'sell' : 'buy',
    positionSide: leg === 'sellLong' ? 'LONG' : 'SHORT', timeInForce: 'GTX', price: PRICE[leg], quantity: opts.qty ?? '0.002',
    orderId: String(5_300_000 + seq), filledQuantity: filled, averagePrice: opts.avg === undefined ? (filled === '0' ? null : PRICE[leg]) : opts.avg,
    ...(filled === '0' ? {} : { fillReportAt: at + 900 }),
    state: opts.state ?? (filled === '0' ? 'canceled' : 'filled'), settled: true, cancels: filled === '0' ? 1 : 0, cancelNotSentSince: null,
    queries: 0, unknownMissingReads: 0, note: opts.note ?? null, preparedAt: at, sentAt: at + 4, createdAt: at, updatedAt: at + 1_000,
  };
}

function legTotals(orders: UnwindOrderRecord[], leg: UnwindLeg) {
  const own = orders.filter(o => o.leg === leg && o.filledQuantity !== '0');
  const priced = own.filter(o => o.averagePrice);
  return {
    filledQty: own.length ? add(...own.map(o => o.filledQuantity)) : '0',
    filledNotional: priced.length ? add(...priced.map(o => mul(o.filledQuantity, o.averagePrice!))) : '0',
    missingFillPrice: priced.length !== own.length, missingFillCount: own.length - priced.length,
  };
}

function task(id: string, status: 'completed' | 'canceled', mode: 'flatten' | 'symmetric', createdAt: number, closedAt: number, orders: UnwindOrderRecord[], reason: string | null, override?: Partial<Record<UnwindLeg, string>>): UnwindTaskRecord {
  const leg = (accountId: string, pairSide: 'long' | 'short', positionSide: 'LONG' | 'SHORT', which: UnwindLeg) => {
    const totals = legTotals(orders, which);
    return {
      accountId, pairSide, positionSide, initialQty: '0.05', targetQty: mode === 'flatten' ? '0.05' : '0.01', actualQty: '0.05', filledAtActualQty: '0',
      ...totals, filledQty: override?.[which] ?? totals.filledQty, pauseReason: null,
    };
  };
  return {
    id, pairId: SIM_TRANSFER_PAIR.id, symbol: 'BTCUSDT', quoteAsset: 'USDT', tickSize: '0.1', quantityStep: '0.001', minQuantity: '0.001',
    maxQuantity: '1000', minNotional: '5', minPrice: '0.1', maxPrice: '1000000', status,
    config: { mode, timeInForce: 'GTX', markGuard: true, targetQty: mode === 'flatten' ? null : '0.01', clipQty: '0.002', maxImbalanceQty: '0.004', improveTicks: 0, skewTicks: 2, minGapTicks: 1, intervalMs: 3000 },
    sellLong: leg(LONG, 'long', 'LONG', 'sellLong'), buyShort: leg(SHORT, 'short', 'SHORT', 'buyShort'),
    market: { extBid: '59990.1', extBidQty: '1.2', extAsk: '60010.6', extAskQty: '0.9', markPrice: '60000.4', markAt: closedAt, at: closedAt, source: 'ws' },
    reason, consecutiveGtxMisses: 0, lastSceneAt: closedAt, createdAt, updatedAt: closedAt, closedAt,
  };
}

{
  const seed = openUnwindStore(dir);
  const flatId = '5a1b2c3d-0000-4000-8000-00000000a001';
  const flatStart = now - 3 * 3_600_000;
  const flatOrders: UnwindOrderRecord[] = [];
  for (let i = 0; i < 28; i++) {
    for (const leg of ['sellLong', 'buyShort'] as const) {
      const seq = flatOrders.length + 1;
      const at = flatStart + i * 6_000 + (leg === 'buyShort' ? 1 : 0);
      // Three GTX rejections per leg leave 25 fills of 0.002 = 0.05 on each side; one long fill lost its average price.
      const missed = i === 4 || i === 13 || i === 22;
      flatOrders.push(order(flatId, seq, leg, at, missed
        ? { state: leg === 'sellLong' ? 'rejected' : 'canceled', note: leg === 'sellLong' ? 'GTX 会吃单被拒' : '对侧未成交，撤单重挂' }
        : { filled: '0.002', ...(leg === 'sellLong' && i === 17 ? { avg: null, note: '成交回报缺均价' } : {}) }));
    }
  }
  const symId = '5a1b2c3d-0000-4000-8000-00000000a002';
  const symStart = now - 40 * 60_000;
  const symOrders: UnwindOrderRecord[] = [];
  for (let i = 0; i < 4; i++) {
    for (const leg of ['sellLong', 'buyShort'] as const) {
      symOrders.push(order(symId, symOrders.length + 1, leg, symStart + i * 6_000 + (leg === 'buyShort' ? 1 : 0), i === 3 ? {} : { filled: '0.002' }));
    }
  }
  seed.tx(() => {
    seed.insertTask(task(flatId, 'completed', 'flatten', flatStart - 1_000, flatStart + 28 * 6_000 + 2_000, flatOrders, null));
    for (const o of flatOrders) seed.insertOrder(o);
    seed.insertTask(task(symId, 'canceled', 'symmetric', symStart - 1_000, symStart + 4 * 6_000 + 2_000, symOrders, '用户结束任务', { sellLong: '0.008' }));
    for (const o of symOrders) seed.insertOrder(o);
  });
  seed.close();
}

const unwind = createAsterUnwind({
  dir, trading,
  pairs: () => [{ id: SIM_TRANSFER_PAIR.id, enabled: service.transferPairs().some(p => p.id === SIM_TRANSFER_PAIR.id && p.enabled), mainAccountId: SIM_TRANSFER_PAIR.mainAccountId, long: LONG, short: SHORT }],
  positionsView: () => service.asterPositions(),
  hasOpenAdl: pairId => service.adlPairs().some(pair => pair.pairId === pairId && pair.incident !== null),
  isWriterActive: () => true,
  assertWriter: () => undefined,
  notify: text => process.stderr.write(`[notify] ${text}\n`),
});

const run = runExecutor({
  executor: service, store, dir, port, app, passes: [],
  tradeRequests: { 'aster-gtx': asterUnwindTradeRequests(unwind.views) },
  moduleHttp: registerModuleHttp([
    asterLedgerHttp(asterLedgerExecution(service), undefined), asterUnwindHttp(unwind.views), nativeSpreadHttp(nativeSpreadExecution(service), undefined),
  ]),
  shell: () => ({ modules: {}, monitor: null }),
  views: { stateFields: asterPageState(service) },
  startedMessage: `ASTER 拆单预览（替身后端）已启动，数据目录 ${dir}`,
});

let link = '';
for (let i = 0; i < 100 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(`登录预览地址：${link ? `${link.replace(/#.*$/, '')}#/pair/${SIM_TRANSFER_PAIR.id}` : `http://127.0.0.1:${port}/`}\n`);

const stop = async () => {
  unwind.close();
  await run.shutdown('signal');
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
