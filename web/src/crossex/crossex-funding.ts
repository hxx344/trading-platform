import type { LegacyVenue, State, Venue } from '../../../src/crossex/types.ts';
import type { Quote } from '../../../src/crossex/market.ts';
import { REST_FUNDING_MAX_AGE_MS } from '../../../src/crossex/types.ts';
import { isLegacyVenue, legacyKoruSymbol, VENUE_NAME as VENUE } from '../../../src/crossex/pair.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { formatDecimal, spreadTone } from './crossex-format.ts';

export type LegFundingStatus = 'ok' | 'unselected' | 'stale' | 'missing' | 'settling';

export interface LegFundingInfo {
  venue: Venue;
  status: LegFundingStatus;
  rate: string | null;
  rateText: string;
  nextFunding: number | null;
  countdown: string | null;
  estimatedFee: string | null;
  tone: 'up' | 'down' | undefined;
  note: string | null;
}

// 只显示本合约可核对的标记和费率。Deribit 以 8 小时为报价口径，连续计费。
export function quoteView(quote: Pick<Quote, 'venue' | 'mark' | 'markAt' | 'funding' | 'nextFunding' | 'bookSpec' | 'fundingAt' | 'intervalHours'>, now: number) {
  const spec = quote.bookSpec;
  const expired = !Number.isSafeInteger(quote.markAt) || quote.markAt <= 0 || quote.markAt > now + 1000
    || now - quote.markAt >= 12000 || Boolean(spec && (now - spec.at >= 30_000 || quote.markAt <= (spec.validAfter ?? 0)));
  const continuous = quote.venue === 'DERIBIT';
  const hourly = quote.venue === 'KRAKEN' || quote.venue === 'LIGHTER';
  // OKX 的费率按分钟计算，独立于秒级标记价，沿用 readMark 的源时间上限。
  const maxAge = quote.venue === 'OKX' ? REST_FUNDING_MAX_AGE_MS : 20_000;
  const priorPeriod = quote.venue === 'OKX' && quote.intervalHours && quote.nextFunding && quote.fundingAt !== undefined
    && quote.fundingAt < quote.nextFunding - quote.intervalHours * 3600000;
  const fundingCurrent = quote.fundingAt === undefined || (Number.isSafeInteger(quote.fundingAt)
    && quote.fundingAt > 0 && quote.fundingAt <= now + 1000 && now - quote.fundingAt < maxAge && !priorPeriod);
  const next = !expired && fundingCurrent && !continuous && quote.nextFunding && Number.isSafeInteger(quote.nextFunding) && quote.nextFunding > now
    ? quote.nextFunding : null;
  const rate = !expired && quote.funding && /^-?\d+(?:\.\d+)?$/.test(quote.funding) && (continuous || next !== null)
    ? formatDecimal(new Decimal(quote.funding).times(100).toFixed(), 8) + '%' : '—';
  const period = continuous ? '8 小时' : hourly ? '1 小时' : '';
  return { expired, continuous, next, rate, period };
}

export function formatFundingCountdown(nextFunding: number, now: number): string {
  const totalSec = Math.floor(Math.max(0, nextFunding - now) / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return days > 0 ? `${days}天 ${hh}:${mm}:${ss}` : `${hh}:${mm}:${ss}`;
}

export function legFundingInfo(
  venue: Venue,
  signedQty: string,
  detailMark: string | undefined,
  quote: Pick<Quote, 'mark' | 'markAt' | 'funding' | 'nextFunding' | 'bookSpec' | 'fundingAt' | 'intervalHours'> | null,
  now: number,
): LegFundingInfo {
  if (!quote) {
    return {
      venue, status: 'unselected', rate: null, rateText: '—', nextFunding: null, countdown: null,
      estimatedFee: null, tone: undefined, note: '切至 ' + VENUE[venue] + ' 查看',
    };
  }
  const staleOkx = venue === 'OKX' && quote.nextFunding !== null && quote.nextFunding > now
    && quoteView({ ...quote, venue }, now).next === null;
  if (staleOkx || !Number.isFinite(quote.markAt) || quote.markAt <= 0 || quote.markAt > now + 1000 || now - quote.markAt >= 12000) {
    return {
      venue, status: 'stale', rate: null, rateText: '—', nextFunding: null, countdown: null,
      estimatedFee: null, tone: undefined, note: '行情过期',
    };
  }
  if (quote.funding === null || quote.nextFunding === null || !Number.isFinite(quote.nextFunding)) {
    return {
      venue, status: 'missing', rate: null, rateText: '—', nextFunding: null, countdown: null,
      estimatedFee: null, tone: undefined, note: '待刷新',
    };
  }
  let rate: InstanceType<typeof Decimal>;
  try { rate = new Decimal(quote.funding); } catch {
    return {
      venue, status: 'missing', rate: null, rateText: '—', nextFunding: null, countdown: null,
      estimatedFee: null, tone: undefined, note: '待刷新',
    };
  }
  if (!rate.isFinite()) {
    return {
      venue, status: 'missing', rate: null, rateText: '—', nextFunding: null, countdown: null,
      estimatedFee: null, tone: undefined, note: '待刷新',
    };
  }
  if (quote.nextFunding <= now) {
    return {
      venue, status: 'settling', rate: null, rateText: '—', nextFunding: null, countdown: null,
      estimatedFee: null, tone: undefined, note: '结算中',
    };
  }
  const rateText = formatDecimal(rate.times(100).toFixed(), 6, { signed: true }) + '%';
  const countdown = formatFundingCountdown(quote.nextFunding, now);
  let qty: InstanceType<typeof Decimal>;
  try { qty = new Decimal(signedQty); } catch {
    return {
      venue, status: 'ok', rate: rate.toFixed(), rateText, nextFunding: quote.nextFunding, countdown,
      estimatedFee: null, tone: undefined, note: '持仓无效',
    };
  }
  if (!qty.isFinite()) {
    return {
      venue, status: 'ok', rate: rate.toFixed(), rateText, nextFunding: quote.nextFunding, countdown,
      estimatedFee: null, tone: undefined, note: '持仓无效',
    };
  }
  if (qty.isZero()) {
    return {
      venue, status: 'ok', rate: rate.toFixed(), rateText, nextFunding: quote.nextFunding, countdown,
      estimatedFee: null, tone: undefined, note: '空仓',
    };
  }
  const rawMark = detailMark ?? quote.mark;
  if (!rawMark) {
    return {
      venue, status: 'ok', rate: rate.toFixed(), rateText, nextFunding: quote.nextFunding, countdown,
      estimatedFee: null, tone: undefined, note: '缺标记价',
    };
  }
  let mark: InstanceType<typeof Decimal>;
  try { mark = new Decimal(rawMark); } catch {
    return {
      venue, status: 'ok', rate: rate.toFixed(), rateText, nextFunding: quote.nextFunding, countdown,
      estimatedFee: null, tone: undefined, note: '缺标记价',
    };
  }
  if (!mark.isFinite() || mark.lte(0)) {
    return {
      venue, status: 'ok', rate: rate.toFixed(), rateText, nextFunding: quote.nextFunding, countdown,
      estimatedFee: null, tone: undefined, note: '缺标记价',
    };
  }
  // 正收负付：多仓正费率付资费（负），空仓正费率收资费（正）
  const cashflow = qty.negated().times(mark).times(rate).toFixed();
  return {
    venue, status: 'ok', rate: rate.toFixed(), rateText, nextFunding: quote.nextFunding, countdown,
    estimatedFee: cashflow, tone: spreadTone(cashflow), note: null,
  };
}

export interface FundingSummary {
  kind: 'flat' | 'same-window' | 'diff-window' | 'unselected' | 'partial';
  netFee: string | null;
  tone: 'up' | 'down' | undefined;
  unselectedVenue: Venue | null;
}

export function summarizeLegFunding(
  legs: readonly LegFundingInfo[],
  positions: Record<LegacyVenue, string>,
  hasMismatch: boolean,
  showPairEarnings: boolean,
): { summary: FundingSummary; note: string } {
  const activeLegs = legs.filter(leg => {
    try {
      if (!isLegacyVenue(leg.venue)) return false;
      const q = new Decimal(positions[leg.venue]);
      return q.isFinite() && !q.isZero();
    } catch { return false; }
  });
  const suffix = [
    hasMismatch ? '当前实仓与本模块有差异，资费按实仓估算' : null,
    showPairEarnings ? '本配对累计资金费与下期年化见「收益明细」' : '按当前实仓估算，实际资金费以入账为准',
  ].filter(Boolean).join(' · ');
  if (activeLegs.length === 0) {
    return {
      summary: { kind: 'flat', netFee: null, tone: undefined, unselectedVenue: null },
      note: '',
    };
  }
  const unselected = activeLegs.find(leg => leg.status === 'unselected') ?? null;
  if (unselected) {
    return {
      summary: { kind: 'unselected', netFee: null, tone: undefined, unselectedVenue: unselected.venue },
      note: VENUE[unselected.venue] + ' 资费未加载，切至该空腿查看 · ' + suffix,
    };
  }
  if (activeLegs.length === 2) {
    const [a, b] = activeLegs;
    if (a.estimatedFee !== null && b.estimatedFee !== null && a.nextFunding !== null && b.nextFunding !== null) {
      if (Math.abs(a.nextFunding - b.nextFunding) <= 60_000) {
        const netFee = new Decimal(a.estimatedFee).plus(b.estimatedFee).toFixed();
        return {
          summary: { kind: 'same-window', netFee, tone: spreadTone(netFee), unselectedVenue: null },
          note: '正收负付（按实仓 × 标记价 × 当前单期费率，仅代表最近同窗结算）· ' + suffix,
        };
      }
      return {
        summary: { kind: 'diff-window', netFee: null, tone: undefined, unselectedVenue: null },
        note: '两腿结算时间不同，按各腿单期分别估算 · ' + suffix,
      };
    }
  }
  return {
    summary: { kind: 'partial', netFee: null, tone: undefined, unselectedVenue: null },
    note: '正收负付（按实仓 × 标记价 × 当前单期费率估算）· ' + suffix,
  };
}

export function koruQuote(market: State['market'], venue: LegacyVenue): Quote | null {
  const { gate, short } = market;
  const exact = [gate, short].find(q => q.venue === venue && q.symbol === legacyKoruSymbol(venue));
  if (exact) return exact;
  // 旧版本的固定 KORU 快照两腿都没有 symbol。
  if (gate.symbol || short.symbol || gate.venue !== 'GATE' || (short.venue !== 'BINANCE' && short.venue !== 'OKX')) return null;
  return venue === 'GATE' ? gate : venue === short.venue ? short : null;
}
