import type { HistoryTruncatedReason, HistoryVenueFilter, HistoryView, OrderType, Plan, Venue,
} from '../../../src/crossex/types.ts';
import { isMakerMode, MAKER_MODES } from '../../../src/crossex/types.ts';
import type { CostUnavailableReason, UnmatchedReason } from '../../../src/crossex/history.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { modeLabel } from './crossex-summary.ts';

export function historyPagePath(params: {
  view: HistoryView;
  venue: HistoryVenueFilter;
  page: number;
  pageSize: 20 | 50 | 100;
  refresh?: boolean;
  loadMore?: boolean;
  bindingVersion?: string;
}): string {
  const qs = new URLSearchParams();
  qs.set('view', params.view);
  qs.set('venue', params.venue);
  qs.set('page', String(params.page));
  qs.set('pageSize', String(params.pageSize));
  if (params.refresh) qs.set('refresh', '1');
  if (params.loadMore) qs.set('loadMore', '1');
  if (params.bindingVersion) qs.set('bindingVersion', params.bindingVersion);
  return `/api/crossex/history?${qs.toString()}`;
}

export function truncatedReasonText(reason: HistoryTruncatedReason | null, hasMore: boolean): string {
  if (reason === 'page-limit') return hasMore ? '本批已达 5 页上限，可继续加载' : '已达单流 50 页硬上限';
  if (reason === 'time-budget') return hasMore ? '本批已达查询时限，可继续加载' : '查询超时已停止';
  if (reason === 'memory-cap') return '已达内存缓存上限（10,000 条/类）';
  if (reason === 'filter-mismatch') return '接口未按合约过滤，已停止翻页';
  if (reason === 'pagination-mismatch') return '分页响应头异常，已停止翻页';
  if (reason === 'no-progress') return '翻页无新增记录，已停止翻页';
  if (reason === 'error') return hasMore ? '本页请求失败，可继续加载重试' : '请求失败已停止';
  return '未完整加载';
}

export function unmatchedReasonText(reason: UnmatchedReason | undefined): string {
  if (reason === 'balance') return '独立调平或缺少同批补齐依据';
  if (reason === 'truncated-boundary') return '历史截断，缺少关联委托';
  if (reason === 'non-terminal') return '委托未结清或关联挂单';
  if (reason === 'inconsistent') return '记录字段不一致';
  if (reason === 'direction-mismatch') return '方向或只减不匹配';
  return '未能关联完整批次';
}

export function costUnavailableText(reason: CostUnavailableReason | null): string | null {
  if (reason === 'missing-fee') return '缺少部分手续费';
  if (reason === 'non-usdt-quote') return '非 USDT 计价，不折算合计成本';
  if (reason === 'non-usdt-fee') return '含非 USDT 手续费';
  if (reason === 'unknown-fee-coin') return '存在未知币种手续费';
  return null;
}

export function costTone(value: string | null | undefined): 'up' | 'down' | undefined {
  if (value == null || value === '') return undefined;
  try {
    const d = new Decimal(value);
    if (!d.isFinite() || d.isZero()) return undefined;
    return d.gt(0) ? 'down' : 'up';
  } catch { return undefined; }
}

export function historyModeLabel(pair: {
  mode?: Plan['mode'];
  shortVenue?: Venue;
  hedgeOrderType?: OrderType;
  fokRepair?: 'full' | 'partial';
}) {
  if (!pair.mode) return '';
  if (pair.fokRepair === 'full' && isMakerMode(pair.mode)) {
    return MAKER_MODES[pair.mode].label + ' + FOK 补对冲';
  }
  const legacy = pair.shortVenue === 'OKX' || pair.shortVenue === 'BINANCE' ? pair.shortVenue : undefined;
  const base = modeLabel(pair.mode, legacy, pair.hedgeOrderType ?? (legacy ? undefined : 'LIMIT'));
  return pair.fokRepair === 'partial' ? base + ' · 含 FOK 补对冲' : base;
}
