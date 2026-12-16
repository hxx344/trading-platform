import type { BackfillGap, ShortReason } from '../funding-arb/types.ts';
import { DAY, SettlementConflict, type Retry, type SettlementCheckpoint, type SettlementStore } from './settlement-store.ts';

export const stages = { head: '最近结算', back: '向前追溯', repair: '缺口修复' };
export type Lane = keyof typeof stages;
export const lanes = Object.keys(stages) as Lane[];

const reasons = {
  limit: '交易所限流', http: '公开接口请求失败', timeout: '读取超时', network: '网络连接失败',
  conflict: '同一结算时刻的费率冲突', pagination: '分页不完整或游标异常',
  identity: '合约目录或身份不匹配', invalid: '结算时间、数值或应答格式无效',
  unavailable: '公开行情服务不可用', other: '历史读取失败，无法进一步分类',
};

export function failureKind(error: unknown): Pick<Retry, 'reason' | 'status'> {
  const { name, message, status } = (error ?? {}) as { name?: string; message?: string; status?: number };
  const msg = typeof message === 'string' ? message : '';
  if (status && Number.isInteger(status) && status >= 400 && status <= 599) {
    return { reason: [418, 429].includes(status) ? 'limit' : 'http', status };
  }
  const reason: keyof typeof reasons =
    error instanceof SettlementConflict || /冲突|conflicting/i.test(msg) ? 'conflict'
    : name === 'TimeoutError' || /timeout|timed out|超时/i.test(msg) ? 'timeout'
    : /分页|游标|续页|区间不完整|pagination|continuation|cursor|page limit/i.test(msg) ? 'pagination'
    : /身份|不匹配|目录|mismatch/i.test(msg) ? 'identity'
    : name === 'SyntaxError' || /无效|上限|超出|invalid|response failed/i.test(msg) ? 'invalid'
    : /fetch failed|network|econn|offline|socket|enotfound/i.test(msg) ? 'network'
    : /行情|未运行|断开/.test(msg) ? 'unavailable' : 'other';
  return { reason };
}

export function failureText(retry: Retry) {
  const { reason, status } = retry;
  if (!reason || !Object.hasOwn(reasons, reason)) return '旧断点未记录原因，可能包含空窗复查';
  const code = status && Number.isInteger(status) && status >= 400 && status <= 599 ? ' · HTTP ' + status : '';
  return reasons[reason as keyof typeof reasons] + code;
}

export function shortReason(s: SettlementCheckpoint, listed: number | null, now: number, fresh: boolean,
  missing: boolean, unavailable: boolean): ShortReason {
  if (unavailable || !s.to) return 'unknown';
  if (listed && listed > now - 30 * DAY) return 'new';
  if (s.boundary === 'limit' && s.from > s.to - 30 * DAY) return 'limit';
  if (missing) return 'missing';
  if (!fresh) return 'stale';
  return 'unknown';
}

export function gapDetails(store: SettlementStore, id: number, s: SettlementCheckpoint, late: number | null,
  repairStart: number | undefined, busy: Lane | undefined, cooldown: number, page: number) {
  const gapTotal = store.gapCount(id) + Number(!!late);
  const gapPages = Math.max(1, Math.ceil(gapTotal / 5)), gapPage = Math.min(page, gapPages);
  const gaps: BackfillGap[] = [];
  if (late && gapPage === 1) {
    gaps.push({ from: late, to: late, interval: null, count: s.head.failures ? null : 1, checks: s.head.empty ?? null,
      reason: s.head.failures ? '末笔读取失败，待核验' : busy === 'head' ? '正在核对末笔' : '末笔尚未查到，可能延迟发布',
      nextAt: Math.max(cooldown, s.head.at) || null });
  }
  for (const row of store.gaps(id, 5 - gaps.length, Math.max(0, (gapPage - 1) * 5 - Number(!!late)))) {
    const { start, end, gap, checks } = row;
    const detached = start < s.from;
    const selected = start === repairStart;
    const failed = s.repair.failures && start === (s.repair.target ?? repairStart);
    const reason = detached ? '旧档待接回，暂缓修复'
      : selected && busy === 'repair' ? '正在修复'
      : failed ? '修复读取失败，等待重试'
      : row.resume ? '分段复查中'
      : selected && s.repairPage ? '逐页定位中'
      : checks && checks >= 2 ? '多次复查仍未补齐，可能受接口可查范围限制'
      : checks ? '复查未补齐，等待再次核验'
      : !gap ? '旧档只有查询范围，笔数待核验' : '按相邻结算周期识别，待复查';
    gaps.push({ from: gap?.from ?? start, to: gap?.to ?? end, interval: gap?.interval ?? null,
      count: gap ? 1 + Math.floor((gap.to - gap.from) / gap.interval) : null, checks, reason,
      nextAt: detached ? null : Math.max(cooldown, row.due, s.repair.at) });
  }
  return { gapTotal, gapPages, gapPage, gaps };
}
