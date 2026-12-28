// 停写副本与离线导出的原单证据对照。只输出库内行号及差异，不输出 UID、原号、凭据或原文。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { add, cmp, decimal, isZero, sub } from '../src/decimal.ts';
import { readLegacyOkx } from '../src/exdiv-arb/bitget-koru/legacy.ts';

type Row = Record<string, unknown>;
const object = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
const time = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const key = (uid: unknown, id: unknown) => JSON.stringify([uid, id]);

function compare(order: Row, remote: Row): string[] {
  const gaps: string[] = [];
  const { expTime, checkedAt, positionAt, updatedAt, fills } = remote;
  if (!time(expTime) || !time(checkedAt) || !time(order.sentAt) || expTime < order.sentAt + 35_000
    || checkedAt <= expTime) gaps.push('接受窗口未核清');
  if (order.instId !== remote.instId || order.side !== remote.side || !['buy', 'sell'].includes(String(order.side))
    || !['EWY-USDT-SWAP', 'KORU-USDT-SWAP'].includes(String(order.instId))
    || typeof remote.ordId !== 'string' || !remote.ordId || (order.remoteOrdId && order.remoteOrdId !== remote.ordId)) {
    gaps.push('合约、方向或交易所原号冲突');
  }
  if (!time(updatedAt) || !time(checkedAt) || updatedAt > checkedAt || !time(order.sentAt) || updatedAt < order.sentAt
    || typeof remote.status !== 'string' || !['filled', 'canceled', 'expired', 'rejected'].includes(remote.status)) gaps.push('缺权威终态');
  if (order.exchangeUpdatedAt != null && (!time(order.exchangeUpdatedAt) || !time(updatedAt)
    || updatedAt < order.exchangeUpdatedAt)) gaps.push('交易所更新时间回退');
  if (order.status !== remote.status) gaps.push('终态不同');
  if (!time(positionAt) || !time(checkedAt) || positionAt <= checkedAt || remote.openOrders !== 0) gaps.push('终态后实仓或挂单未核清');
  try {
    const filled = decimal(remote.filledSz, 'nonnegative');
    const requested = decimal(order.requestedSz, 'positive');
    if (cmp(filled, requested) > 0 || filled !== decimal(order.filledSz, 'nonnegative') || filled !== decimal(order.bookedFilledSz ?? '0', 'nonnegative')
      || (remote.status === 'filled' && filled !== requested)
      || (remote.status === 'rejected' && !isZero(filled))) gaps.push('累计、已记或委托数量冲突');
    const seen = new Map<string, Row>();
    let sum = '0', fee = '0';
    if (!Array.isArray(fills)) throw new Error();
    for (const f of fills) {
      if (!object(f) || typeof f.tradeId !== 'string' || !f.tradeId || seen.has(f.tradeId) || f.ordId !== remote.ordId
        || !time(f.ts) || !time(updatedAt) || !time(order.sentAt) || f.ts < order.sentAt || f.ts > updatedAt) throw new Error();
      seen.set(f.tradeId, f);
      decimal(f.fillPx, 'positive');
      sum = add(sum, decimal(f.fillSz, 'positive'));
      fee = add(fee, decimal(f.fee));
    }
    if (!object(order.fillsByTradeId)) gaps.push('旧单逐笔证据缺失');
    else for (const [tradeId, saved] of Object.entries(order.fillsByTradeId)) {
      const remoteFill = seen.get(tradeId);
      if (!remoteFill || !object(saved) || saved.tradeId !== tradeId || saved.ordId !== remoteFill.ordId
        || saved.ts !== remoteFill.ts || decimal(saved.fillSz) !== decimal(remoteFill.fillSz)
        || decimal(saved.fillPx) !== decimal(remoteFill.fillPx) || decimal(saved.fee) !== decimal(remoteFill.fee)) {
        gaps.push('旧单已见逐笔缺失或冲突');
        break;
      }
    }
    if (sum !== filled || fee !== decimal(remote.fee) || fee !== decimal(order.fee) || fee !== decimal(order.bookedFee ?? '0')) gaps.push('逐笔数量或费用冲突');
    // 只核查用户给定的原有外仓和归属，绝不从实仓反向认领。
    const owned = sub(decimal(remote.position), decimal(remote.external));
    if (!isZero(owned)) gaps.push('扣除外仓后仍有余量');
  } catch { gaps.push('逐笔、费用或外仓证据不完整'); }
  return gaps;
}

export function auditLegacyOkx(dataDir: string, evidence: unknown = []) {
  if (!Array.isArray(evidence)) throw new Error('证据文件应为 JSON 数组');
  const records = new Map<string, Row | null>();
  const remoteKeys = new Set<string>(), ambiguous = new Set<string>();
  const remoteKey = (row: Row) => JSON.stringify([row.uid, row.instId, row.ordId]);
  for (const item of evidence) {
    if (!object(item) || typeof item.uid !== 'string' || !item.uid || typeof item.clOrdId !== 'string' || !item.clOrdId) {
      throw new Error('缺少账户与原号');
    }
    const k = key(item.uid, item.clOrdId);
    const remote = remoteKey(item);
    if (remoteKeys.has(remote)) ambiguous.add(remote);
    remoteKeys.add(remote);
    records.set(k, records.has(k) ? null : item);
  }
  const report = readLegacyOkx(dataDir, (db, blocker) => {
    const tasks = db.prepare(`SELECT rowid AS rowNumber FROM jobs
      WHERE action NOT IN ('open','close','rebalance','reconcile') OR action IS NOT json_extract(json, '$.action')
      ORDER BY rowid`).all().map(r => r.rowNumber);
    const hasUid = db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name='uid'").get();
    const rows = db.prepare(`SELECT o.rowid AS rowNumber, o.cl_ord_id, o.json, o.inst_id, o.role, o.status, o.job_id, o.remote_ord_id,
      ${hasUid ? "NULLIF(o.uid,'')" : "NULL"} AS uid, j.binding_uid, j.rowid AS jobRow
      FROM orders o LEFT JOIN jobs j ON j.id=o.job_id ORDER BY o.rowid`);
    const orders = [];
    for (const row of rows.iterate()) {
      const order: unknown = JSON.parse(String(row.json));
      if (!object(order)) throw new Error();
      const uid = row.uid ?? order.bindingUid ?? row.binding_uid;
      const gaps: string[] = [];
      if (typeof uid !== 'string' || !uid || !row.jobRow || (order.bindingUid && uid !== order.bindingUid)
        || row.job_id !== order.jobId || row.remote_ord_id !== order.remoteOrdId
        || row.cl_ord_id !== order.clOrdId || row.inst_id !== order.instId || row.role !== order.role || row.status !== order.status) {
        gaps.push('本地账户、原号或任务归属不明');
      }
      const k = key(uid, row.cl_ord_id);
      const remote = records.get(k);
      records.delete(k);
      if (!remote) gaps.push(remote === null ? '同户同号证据重复' : '缺交易所原单证据');
      else {
        if (ambiguous.has(remoteKey(remote))) gaps.push('交易所原号证据重复使用');
        gaps.push(...compare(order, remote));
      }
      orders.push({ row: row.rowNumber, jobRow: row.jobRow,
        handoff: String(order.errorMessage).includes('人工双读交接结清'),
        repair: ['rh', 'rr'].includes(String(row.role)) || /^ek1[0-9a-f]{14}(?:rh|rr)\d{6}$/.test(String(row.cl_ord_id)),
        gaps });
    }
    return { blocker, tasks, orders, unmatched: records.size, manualReviewRequired: true };
  });
  if (!report || typeof report === 'string') throw new Error('缺少完整可读的旧账副本');
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [, , dir, file] = process.argv;
    if (!dir || process.argv.length > 4) throw new Error();
    const result = auditLegacyOkx(dir, file ? JSON.parse(readFileSync(file, 'utf8')) : []);
    console.log(JSON.stringify(result, null, 2));
    if (result.blocker || result.unmatched || result.orders.some(o => o.gaps.length)) process.exitCode = 2;
  } catch {
    console.error('旧 OKX 只读核对失败。请检查停写副本目录和可选的原单证据 JSON，保留隔离。');
    process.exitCode = 1;
  }
}
