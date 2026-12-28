// v0.367.0 及更早版本的 OKX EWY/KORU 账本只用于升级隔离。不得初始化、迁移或清理旧库。
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { add, cmp, decimal, isZero } from '../../decimal.ts';

const OLD_DB = 'exdiv-okx-koru.sqlite';

function blocked(reason: string): string {
  return `旧版 OKX 1:3（${OLD_DB}）${reason}，暂停四腿 OKX 增险。保留旧库与占用，按原号核实接受窗口、权威终态、累计成交及成交后实仓。禁止用旧版交接、空挂单或滞后实仓解除隔离。`;
}

function positionClear(record: {
  position?: { status: string; ewyQty: string; koruQty: string; attentionReason?: unknown };
  settledOrderBarriers?: unknown;
}): boolean {
  const { position, settledOrderBarriers } = record;
  return position?.status === 'flat' && isZero(position.ewyQty) && isZero(position.koruQty)
    && !position.attentionReason
    && settledOrderBarriers !== null && typeof settledOrderBarriers === 'object'
    && !Array.isArray(settledOrderBarriers) && Object.keys(settledOrderBarriers).length === 0;
}

function inspect(db: DatabaseSync): string | null {
  const version = db.prepare('PRAGMA user_version').get()?.user_version;
  if (version !== 1 && version !== 2) return blocked('版本无法识别');
  if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') return blocked('完整性检查失败');
  const raw = db.prepare('SELECT json FROM ledger_state WHERE id = 1').get()?.json;
  if (typeof raw !== 'string') return blocked('缺少总账');
  const ledger = JSON.parse(raw);
  if (ledger.ledgerBlocked !== false || ledger.ledgerBlockReason
    || (ledger.ledgerBlockedUids !== undefined
      && (!Array.isArray(ledger.ledgerBlockedUids) || ledger.ledgerBlockedUids.length > 0))) {
    return blocked('账本锁停或锁状态不明');
  }
  if (!positionClear(ledger)) return blocked('总账有持仓、待核或未清的订单屏障');
  // 版本字段与分户表不一致时不能按 v1 跳过已经存在的分户证据。
  if (version === 2 || db.prepare("SELECT 1 FROM sqlite_schema WHERE name='account_positions'").get()) {
    for (const row of db.prepare('SELECT status, json FROM account_positions').iterate()) {
      if (row.status !== 'flat' || typeof row.json !== 'string' || !positionClear(JSON.parse(row.json))) {
        return blocked('分账户有持仓、待核或未清的订单屏障');
      }
    }
  }
  // 历史 attention 的账户现场与原单分开核对。旧版交接可能改写终态，修复可能下修已记成交。
  if (db.prepare(`SELECT 1 FROM jobs WHERE status IS NULL OR status IS NOT json_extract(json, '$.status')
    OR status NOT IN ('completed','stopped','failed','attention') LIMIT 1`).get()) return blocked('存在在途或状态不明的任务');
  if (db.prepare(`SELECT 1 FROM orders WHERE status IS NULL OR status IS NOT json_extract(json, '$.status')
    OR status NOT IN ('filled','canceled','expired','rejected','not_sent','not_created') LIMIT 1`).get()) {
    return blocked('存在未决或状态不明的委托');
  }
  // 旧库无法证明双读时已过接受窗口，或平仓数量包含修复的全部成交。即使后来回到 flat 也不自动放行。
  if (db.prepare(`SELECT 1 FROM orders WHERE json_extract(json, '$.errorMessage') LIKE '%人工双读交接结清%'
    OR json_extract(json,'$.role') IN ('rh','rr')
    LIMIT 1`).get() || db.prepare(`SELECT 1 FROM jobs WHERE json_extract(json,'$.action') IS NULL
      OR json_extract(json,'$.action') NOT IN ('open','close','rebalance','reconcile') LIMIT 1`).get()) {
    return blocked('存在历史交接、修复或归属不明的订单，须人工核清');
  }
  // 旧版另存检索列，不能让被覆盖的 JSON 掩盖交接、修复或错号。
  if (db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='action'").get()
    && db.prepare("SELECT 1 FROM jobs WHERE action IS NOT json_extract(json, '$.action') LIMIT 1").get()) {
    return blocked('历史任务操作与记录冲突');
  }
  if (db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name='role'").get()
    && db.prepare("SELECT 1 FROM orders WHERE role IS NOT json_extract(json, '$.role') OR cl_ord_id IS NOT json_extract(json, '$.clOrdId') LIMIT 1").get()) {
    return blocked('历史订单角色或原号与记录冲突');
  }
  for (const row of db.prepare('SELECT json FROM orders').iterate()) {
    const order = JSON.parse(String(row.json));
    if (/^ek1[0-9a-f]{14}(?:rh|rr)\d{6}$/.test(order.clOrdId)) return blocked('原号包含历史修复，须人工核清');
    try {
      const filled = decimal(order.filledSz, 'nonnegative');
      const booked = decimal(order.bookedFilledSz === undefined ? '0' : order.bookedFilledSz, 'nonnegative');
      // 旧版累计可被滞后回报下修。逐笔可能不全，但已经看见的成交是不可抹去的下界。
      if (order.fillsByTradeId !== undefined) {
        const fills = order.fillsByTradeId;
        if (!fills || typeof fills !== 'object' || Array.isArray(fills)) return blocked('逐笔成交证据无法核实');
        let seen = '0';
        for (const [id, fill] of Object.entries(fills)) {
          if (!id || !fill || typeof fill !== 'object' || !('tradeId' in fill) || fill.tradeId !== id || !('fillSz' in fill)) {
            return blocked('逐笔成交证据无法核实');
          }
          seen = add(seen, decimal(fill.fillSz, 'positive'));
        }
        if (cmp(seen, filled) > 0) return blocked('已见逐笔超过订单累计成交，归属不明');
      }
      if (filled !== booked || (order.status === 'filled' && isZero(filled)) ||
          (!['filled', 'canceled', 'expired'].includes(order.status) && !isZero(filled))) {
        return blocked('订单累计成交与已记数量或终态存在冲突，归属不明');
      }
    } catch {
      return blocked('订单累计成交或已记数量无法核实');
    }
  }
  return null;
}

/** 仅在唯一写者启动时读一次。L063：有遗留日志时不能忽略 WAL，也不能在旧目录创建或重建 SHM。 */
export function readLegacyOkx<T>(dataDir: string, read: (db: DatabaseSync, blocker: string | null) => T): T | string | null {
  const file = join(dataDir, OLD_DB);
  try {
    const main = lstatSync(file, { throwIfNoEntry: false });
    for (const suffix of ['-journal', '-wal', '-shm']) {
      const sidecar = lstatSync(file + suffix, { throwIfNoEntry: false });
      if (sidecar && (!sidecar.isFile() || sidecar.size > 0 || !main)) return blocked('有未核清的数据库日志');
    }
    if (!main) return null;
    if (!main.isFile()) return blocked('不是普通文件');
    const db = new DatabaseSync(pathToFileURL(file).href + '?immutable=1', { readOnly: true });
    try {
      return read(db, inspect(db));
    } finally {
      db.close();
    }
  } catch {
    // 文件路径、旧委托原文、UID 和底层异常均不得透传。
    return blocked('无法读取或账本结构损坏');
  }
}

export function legacyOkxBlocker(dataDir: string): string | null {
  return readLegacyOkx(dataDir, (_db, blocker) => blocker);
}
