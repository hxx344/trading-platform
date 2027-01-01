// 本地只读分页。三类游标分别是采样毫秒、逐笔序号 k 和信号 id。
import { KEY_HINT, reject } from './engine-shared.ts';
import { SAMPLE_FIELDS, SAMPLE_FORMAT, legKey, parsePairKey, upgradeKey } from './model.ts';
import { parseScalpPairKey } from './scalp.ts';
import { SAMPLE_RETENTION_DAYS, type VarLighterStore } from './store.ts';
import { TICK_SEQ, type TickReader } from './tick-store.ts';
import type { SamplesView, SignalsView, TicksView } from './views.ts';

/** 样本导出每页的上限。 */
export const SAMPLES_PAGE_MAX = 1000;
/** 逐笔一档每页最多行数（第 30 节）；另受 SAMPLE_ROWS_MAX_BYTES 限制。 */
export const TICKS_PAGE_MAX = 20_000;
/** 行数据留在 480 KiB 内，给只读令牌的 512 KiB 应答上限留出列名和分页元数据空间。 */
const SAMPLE_ROWS_MAX_BYTES = 480 * 1024;

interface PageSource {
  store: Pick<VarLighterStore, 'samplesAfter' | 'firstAt'>;
  ticksDb(): Pick<TickReader, 'ticksAfter' | 'signalsAfter' | 'refOf' | 'range'> | null;
  retentionDays(): number;
}

export function createEnginePages({ store, ticksDb, retentionDays }: PageSource) {
  /**
   * 原始样本的一页（docs/mcp.md 第 8.3 节），供客户端拉到本机回测：只读本地库，不看配对是否仍在采集，失联配对的历史也能读。
   * after 不含本身；limit 1–1000。旧键（rh:AAPL）按新键读。
   */
  function samplesPage(symbolRaw: unknown, afterRaw: unknown, limitRaw: unknown): SamplesView {
    const symbol = upgradeKey(String(symbolRaw ?? '')) ?? reject('invalid_symbol', KEY_HINT);
    const after = afterRaw === null || afterRaw === undefined ? 0 : Number(afterRaw);
    if (!/^\d{1,15}$/.test(String(afterRaw ?? '0')) || !Number.isSafeInteger(after)) reject('invalid_after', 'after 须为毫秒时刻（非负整数）');
    const limit = limitRaw === null || limitRaw === undefined ? SAMPLES_PAGE_MAX : Number(limitRaw);
    if (!/^\d{1,4}$/.test(String(limitRaw ?? SAMPLES_PAGE_MAX)) || limit < 1 || limit > SAMPLES_PAGE_MAX) reject('invalid_limit', `limit 须为 1–${SAMPLES_PAGE_MAX} 的整数`);
    const samples = store.samplesAfter(symbol, after, limit);
    const rows: SamplesView['rows'] = [];
    let bytes = 0;
    for (const sample of samples) {
      const row = SAMPLE_FIELDS.map(field => sample[field]);
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (bytes > SAMPLE_ROWS_MAX_BYTES && rows.length) break;
      rows.push(row);
    }
    return {
      symbol, format: SAMPLE_FORMAT, columns: SAMPLE_FIELDS, rows,
      next: samples.length === limit || rows.length < samples.length ? samples[rows.length - 1].t : null,
      firstAt: store.firstAt(symbol), retentionDays: SAMPLE_RETENTION_DAYS,
    };
  }

  const cursorOf = (raw: unknown, name: string): number => {
    const value = raw === null || raw === undefined ? 0 : Number(raw);
    if (!/^\d{1,16}$/.test(String(raw ?? '0')) || !Number.isSafeInteger(value)) reject(`invalid_${name}`, `${name} 须为非负整数`);
    return value;
  };
  const limitOf = (raw: unknown, max: number): number => {
    const value = raw === null || raw === undefined ? Math.min(max, SAMPLES_PAGE_MAX) : Number(raw);
    if (!/^\d{1,5}$/.test(String(raw ?? '1')) || value < 1 || value > max) reject('invalid_limit', `limit 须为 1–${max} 的整数`);
    return value;
  };
  /** 一条腿的逐笔一档的一页（第 30 节）：只按腿键读录制库，不看配对是否仍在采集。after 是上一页的 next，不含本身。 */
  function ticksPage(symbolRaw: unknown, legRaw: unknown, afterRaw: unknown, limitRaw: unknown): TicksView {
    const rawSymbol = String(symbolRaw ?? '');
    const scalpParsed = parseScalpPairKey(rawSymbol);
    const side = legRaw === null || legRaw === undefined ? 'a' : String(legRaw);
    if (side !== 'a' && side !== 'b' && side !== 'binance' && side !== 'arcus') reject('invalid_leg', 'leg 须为 a、b、binance 或 arcus');
    const after = cursorOf(afterRaw, 'after'), limit = limitOf(limitRaw, TICKS_PAGE_MAX), db = ticksDb();
    let leg: string;
    if (scalpParsed) {
      if (side === 'arcus') return reject('arcus_unmapped', '剥头皮配对没有录到对应的 Arcus 合约', 404);
      leg = side === 'b' ? legKey(scalpParsed.entropy) : `binance:${scalpParsed.lead.symbol}`;
    } else {
      const key = upgradeKey(rawSymbol) ?? reject('invalid_symbol', KEY_HINT), parsed = parsePairKey(key);
      if (!parsed) return reject('invalid_symbol', KEY_HINT);
      // 参考腿（第 36 / 48 节）的腿键来自录制库里记下的对应关系，不按代码猜。
      leg = side === 'binance'
        ? db?.refOf(key, 'binance') ?? reject('binance_unmapped', '这个配对没有录到对应的 Binance 合约', 404)
        : side === 'arcus'
          ? db?.refOf(key, 'arcus') ?? reject('arcus_unmapped', '这个配对没有录到对应的 Arcus 合约', 404)
          : legKey(side === 'a' ? parsed.a : parsed.b);
    }
    const found = db ? db.ticksAfter(leg, after, limit) : [];
    // 本页有带交易所时间的行就给 6 列（挂单量两列占位，位置固定）；一行都没有时列与原来相同（第 63 节）。
    const includeSrc = found.some(row => row.src !== undefined);
    const includeQty = includeSrc || leg.startsWith('binance:') || found.some(row => row.bidQty !== null || row.askQty !== null);
    const rows: TicksView['rows'] = [];
    let bytes = 0;
    for (const row of found) {
      const item: TicksView['rows'][number] = includeSrc
        ? [Math.floor(row.k / TICK_SEQ), row.bid, row.ask, row.bidQty, row.askQty, row.src ?? null]
        : includeQty
        ? [Math.floor(row.k / TICK_SEQ), row.bid, row.ask, row.bidQty, row.askQty]
        : [Math.floor(row.k / TICK_SEQ), row.bid, row.ask];
      bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (bytes > SAMPLE_ROWS_MAX_BYTES && rows.length) break;
      rows.push(item);
    }
    return {
      leg,
      columns: includeSrc ? ['t', 'bid', 'ask', 'bidQty', 'askQty', 'src'] : includeQty ? ['t', 'bid', 'ask', 'bidQty', 'askQty'] : ['t', 'bid', 'ask'],
      rows,
      next: found.length && (found.length === limit || rows.length < found.length) ? found[rows.length - 1].k : null,
      ...(db ? db.range(leg) : { firstAt: null, lastAt: null }), retentionDays: retentionDays(),
    };
  }
  /** 到线信号的一页（第 30 节）：symbol 可省；after 是上一页的 next（信号 id），不含本身。 */
  function signalsPage(symbolRaw: unknown, afterRaw: unknown, limitRaw: unknown): SignalsView {
    const symbol = symbolRaw === null || symbolRaw === undefined || symbolRaw === '' ? null : upgradeKey(String(symbolRaw)) ?? reject('invalid_symbol', KEY_HINT);
    const after = cursorOf(afterRaw, 'after'), limit = limitOf(limitRaw, SAMPLES_PAGE_MAX);
    const found = ticksDb()?.signalsAfter(symbol, after, limit) ?? [], rows: SignalsView['rows'] = [];
    let bytes = 0;
    for (const row of found) {
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (bytes > SAMPLE_ROWS_MAX_BYTES && rows.length) break;
      rows.push(row);
    }
    return { symbol, rows, next: rows.length && (found.length === limit || rows.length < found.length) ? rows[rows.length - 1].id : null, retentionDays: retentionDays() };
  }

  return { samplesPage, ticksPage, signalsPage };
}
