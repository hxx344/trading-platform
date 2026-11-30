// Pure form parsing, confirmation text and formatting helpers for ASTER bilateral unwind (GTX / HIDDEN).
// Kept DOM-free so unit tests (web/test/unwind-form.test.mjs) can import it directly.

export type UnwindMode = 'symmetric' | 'flatten';
export type UnwindTimeInForce = 'GTX' | 'HIDDEN';
export type UnwindTaskStatus = 'running' | 'pausing' | 'paused' | 'stopping' | 'halted' | 'completed' | 'canceled';
export type UnwindOrderState = 'prepared' | 'sending' | 'open' | 'canceling' | 'unknown' | 'filled' | 'canceled' | 'expired' | 'rejected' | 'not-sent' | 'not-created';

export interface UnwindCandidate {
  symbol: string;
  longPairSide: 'long' | 'short';
  shortPairSide: 'long' | 'short';
  longQty: string;
  longPositionSide: string;
  shortQty: string;
  shortPositionSide: string;
  markPrice: string;
  initialGap: string;
}

export interface UnwindConfigView {
  mode: UnwindMode;
  timeInForce?: UnwindTimeInForce;
  markGuard?: boolean;
  targetQty: string | null;
  clipQty: string;
  maxImbalanceQty: string;
  improveTicks: number;
  skewTicks: number;
  minGapTicks: number;
  intervalMs: number;
}

export interface UnwindLegView {
  account: string;
  pairSide: 'long' | 'short';
  positionSide: string;
  initialQty: string;
  targetQty: string;
  actualQty: string;
  filledQty: string;
  remainingQty: string;
  avgPrice: string | null;
  filledNotional: string;
  pauseReason: string | null;
}

export interface UnwindTaskView {
  id: string;
  pairId: string;
  symbol: string;
  quoteAsset: string;
  tickSize: string;
  quantityStep: string;
  minQuantity: string;
  status: UnwindTaskStatus;
  config: UnwindConfigView;
  sellLong: UnwindLegView;
  buyShort: UnwindLegView;
  netFilledGap: string;
  realizedSpread: string | null;
  realizedMatchedQty: string;
  realizedPnlEstimate: string | null;
  market: { extBid: string | null; extBidQty: string | null; extAsk: string | null; extAskQty: string | null; markPrice?: string | null; markAt?: number | null; at: number; source?: 'ws' | 'rest' } | null;
  reason: string | null;
  consecutiveGtxMisses: number;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
}

export interface UnwindOrderView {
  clientOrderId: string;
  leg: 'sellLong' | 'buyShort';
  side: 'buy' | 'sell';
  positionSide: string;
  timeInForce?: UnwindTimeInForce;
  price: string;
  quantity: string;
  filledQuantity: string;
  averagePrice: string | null;
  state: UnwindOrderState;
  settled: boolean;
  note: string | null;
  preparedAt: number;
  sentAt: number | null;
  updatedAt: number;
}

export interface UnwindStateView {
  available: boolean;
  error: string | null;
  pairId: string;
  pairEnabled: boolean;
  hasOpenAdl: boolean;
  defaults: { mode: UnwindMode; timeInForce?: UnwindTimeInForce; markGuard?: boolean; improveTicks: number; skewTicks: number; minGapTicks: number; intervalMs: number };
  candidates: UnwindCandidate[];
  activeTask: UnwindTaskView | null;
  activeOrders: UnwindOrderView[];
  recentTasks: UnwindTaskView[];
}

export interface UnwindPreviewView {
  previewId: string;
  pairId: string;
  symbol: string;
  quoteAsset: string;
  expiresAt: number;
  config: UnwindConfigView;
  rule: {
    symbol: string;
    tickSize: string;
    quantityStep: string;
    minQuantity: string;
    maxQuantity: string;
    minNotional: string;
    quoteAsset: string;
  };
  longPairSide: 'long' | 'short';
  shortPairSide: 'long' | 'short';
  longQty: string;
  longPositionSide: string;
  shortQty: string;
  shortPositionSide: string;
  sellTargetQty: string;
  buyTargetQty: string;
  initialGap: string;
  extBid: string;
  extBidQty: string;
  extAsk: string;
  extAskQty: string;
  markPrice?: string | null;
  spread: string;
  initialQuotes: {
    sellPrice: string | null;
    sellQty: string | null;
    buyPrice: string | null;
    buyQty: string | null;
    pauseReason: { buy: string | null; sell: string | null };
  };
  notes: string[];
}

export interface UnwindDraft {
  symbol: string;
  mode: UnwindMode;
  timeInForce: UnwindTimeInForce;
  markGuard: boolean;
  targetQty: string;
  clipQty: string;
  maxImbalanceQty: string;
  improveTicks: string;
  skewTicks: string;
  minGapTicks: string;
  intervalSec: string;
}

export const UNWIND_STATUS_LABELS: Record<UnwindTaskStatus, string> = {
  running: '挂单平仓中',
  pausing: '正在撤单暂停',
  paused: '已暂停',
  stopping: '正在撤单结束',
  halted: '异常暂停（需核对）',
  completed: '已完成',
  canceled: '已结束',
};

export const UNWIND_ORDER_STATE_LABELS: Record<UnwindOrderState, string> = {
  prepared: '待发送',
  sending: '发送中',
  open: '盘口挂单中',
  canceling: '撤单中',
  unknown: '结果未知核对中',
  filled: '已成交',
  canceled: '已撤销',
  expired: '未入簿/已过期',
  rejected: '被拒绝',
  'not-sent': '未发送',
  'not-created': '核对未创建',
};

const POS_DEC = /^\d+(?:\.\d{1,18})?$/;
const INT_TEXT = /^\d+$/;
const SEC_TEXT = /^\d+(?:\.\d{1,3})?$/;

export function defaultUnwindDraft(candidate: UnwindCandidate | null): UnwindDraft {
  const smaller = candidate ? Math.min(Number(candidate.longQty), Number(candidate.shortQty)) : 0;
  let clip = '100';
  if (Number.isFinite(smaller) && smaller > 0) {
    if (smaller >= 5000) clip = '300';
    else if (smaller >= 500) clip = '50';
    else if (smaller >= 5) clip = String(Math.max(1, Math.floor(smaller / 5)));
    else {
      const raw = smaller / 5;
      const fixed = raw >= 0.0001 ? raw.toFixed(4) : raw.toFixed(8);
      clip = fixed.replace(/\.?0+$/, '') || '0.00000001';
    }
  }
  const maxImb = (Number(clip) * 2).toFixed(8).replace(/\.?0+$/, '');
  return {
    symbol: candidate?.symbol ?? '',
    mode: 'flatten',
    timeInForce: 'GTX',
    markGuard: true,
    targetQty: '',
    clipQty: clip,
    maxImbalanceQty: maxImb,
    improveTicks: '1',
    skewTicks: '2',
    minGapTicks: '1',
    intervalSec: '3',
  };
}

function parseIntRange(raw: string, min: number, max: number, label: string): { value: number } | { error: string } {
  const trimmed = raw.trim();
  if (!INT_TEXT.test(trimmed)) return { error: `${label}须为 ${min} 至 ${max} 的整数` };
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < min || num > max) return { error: `${label}须为 ${min} 至 ${max} 的整数` };
  return { value: num };
}

export function parseUnwindPreviewBody(pairId: string, draft: UnwindDraft): {
  pairId: string;
  symbol: string;
  mode: UnwindMode;
  timeInForce: UnwindTimeInForce;
  markGuard: boolean;
  targetQty: string | null;
  clipQty: string;
  maxImbalanceQty: string;
  improveTicks: number;
  skewTicks: number;
  minGapTicks: number;
  intervalMs: number;
} | { error: string } {
  const symbol = draft.symbol.trim();
  if (!symbol) return { error: '请选择要平仓的合约' };
  const mode: UnwindMode = draft.mode === 'symmetric' ? 'symmetric' : 'flatten';
  const timeInForce: UnwindTimeInForce = draft.timeInForce === 'HIDDEN' ? 'HIDDEN' : 'GTX';

  const targetTrim = draft.targetQty.trim();
  let targetQty: string | null = null;
  if (mode === 'symmetric' && targetTrim !== '') {
    if (!POS_DEC.test(targetTrim) || Number(targetTrim) <= 0) return { error: '目标平仓量须为正数' };
    targetQty = targetTrim;
  }

  const clipQty = draft.clipQty.trim();
  if (!POS_DEC.test(clipQty) || Number(clipQty) <= 0) return { error: '单笔挂单量须为正数' };
  const maxImbalanceQty = draft.maxImbalanceQty.trim();
  if (!POS_DEC.test(maxImbalanceQty) || Number(maxImbalanceQty) <= 0) return { error: '最大净敞口须为正数' };
  if (Number(maxImbalanceQty) < Number(clipQty)) return { error: '最大净敞口不能小于单笔挂单量' };

  const improve = parseIntRange(draft.improveTicks, 0, 5, '内缩跳动点');
  if ('error' in improve) return improve;
  const skew = parseIntRange(draft.skewTicks, 0, 10, '追平跳动点');
  if ('error' in skew) return skew;
  const minGap = parseIntRange(draft.minGapTicks, 1, 50, '最小防自成交间距');
  if ('error' in minGap) return minGap;

  const secTrim = draft.intervalSec.trim();
  if (!SEC_TEXT.test(secTrim)) return { error: '轮询间隔须为 1.5 至 30 秒' };
  const intervalMs = Math.round(Number(secTrim) * 1000);
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1_500 || intervalMs > 30_000) return { error: '轮询间隔须为 1.5 至 30 秒' };

  return {
    pairId,
    symbol,
    mode,
    timeInForce,
    markGuard: draft.markGuard !== false,
    targetQty,
    clipQty,
    maxImbalanceQty,
    improveTicks: improve.value,
    skewTicks: skew.value,
    minGapTicks: minGap.value,
    intervalMs,
  };
}

export const sideTag = (pairSide: 'long' | 'short'): 'A' | 'B' => (pairSide === 'long' ? 'A' : 'B');

export function unwindConfirmText(preview: UnwindPreviewView): string {
  const q = preview.initialQuotes;
  const tif: UnwindTimeInForce = preview.config.timeInForce === 'HIDDEN' ? 'HIDDEN' : 'GTX';
  const tifText = tif === 'HIDDEN' ? 'HIDDEN（隐藏单，盘口不可见）' : 'GTX（Post-Only 仅挂单）';
  const guardText = preview.config.markGuard === false ? '关闭（仅按外部盘口）' : '开启（按标记价防毒流）';
  const modeText = preview.config.mode === 'flatten' ? '双边全平（含初始差额）' : '对称减仓';
  const longSide = sideTag(preview.longPairSide);
  const shortSide = sideTag(preview.shortPairSide);
  const sellQuote = q.sellPrice && q.sellQty ? `${q.sellPrice} × ${q.sellQty}` : `暂挂起（${q.pauseReason.sell ?? '等待'}）`;
  const buyQuote = q.buyPrice && q.buyQty ? `${q.buyPrice} × ${q.buyQty}` : `暂挂起（${q.pauseReason.buy ?? '等待'}）`;
  const markPart = preview.markPrice ? ` · 标记价 ${preview.markPrice}` : '';
  const riskLine = tif === 'HIDDEN'
    ? '当前为隐藏单 (HIDDEN)，盘口不可见且与 GTX 互斥，无交易所级 Post-Only 保护；若发单在途盘口跳穿可能直接吃单成交。遇 ADL、配对停用或外部挂单会自动撤单暂停。'
    : '全程仅下 Post-Only (GTX) 只减仓限价单，绝不主动吃单；遇 ADL、配对停用或外部挂单会自动撤单暂停。';
  return [
    `确认启动配对 ${preview.pairId} 的 ${preview.symbol} 双边错价${tif === 'HIDDEN' ? '隐藏单' : ' GTX'} 拆单平仓？`,
    `模式：${modeText} · 挂单方式：${tifText} · 标记价防毒流：${guardText}`,
    `当前持仓：${longSide} 多侧 ${preview.longQty} / ${shortSide} 空侧 ${preview.shortQty}（空−多差额 ${preview.initialGap}）`,
    `目标平仓：${longSide} 多侧卖出 ${preview.sellTargetQty} · ${shortSide} 空侧买入 ${preview.buyTargetQty}`,
    `拆分参数：单笔 ${preview.config.clipQty} · 最大净敞口 ${preview.config.maxImbalanceQty} · 最小防自成交间距 ${preview.config.minGapTicks} tick`,
    `外部盘口：买一 ${preview.extBid}（${preview.extBidQty}） / 卖一 ${preview.extAsk}（${preview.extAskQty}），点差 ${preview.spread} ${preview.quoteAsset}${markPart}`,
    `首批拟挂：${longSide} 平多卖单 ${sellQuote} · ${shortSide} 平空买单 ${buyQuote}`,
    riskLine,
  ].join('\n');
}

export function formatSpreadSummary(task: Pick<UnwindTaskView, 'realizedSpread' | 'realizedMatchedQty' | 'realizedPnlEstimate' | 'quoteAsset'>): {
  text: string;
  tone: 'mint' | 'amber' | 'muted';
} {
  if (task.realizedSpread === null || Number(task.realizedMatchedQty) <= 0) {
    return { text: '尚无双边匹配成交', tone: 'muted' };
  }
  const spread = Number(task.realizedSpread);
  const pnl = task.realizedPnlEstimate !== null ? Number(task.realizedPnlEstimate) : null;
  const sign = spread > 0 ? '+' : '';
  const pnlSign = pnl !== null && pnl > 0 ? '+' : '';
  const pnlPart = pnl !== null && Number.isFinite(pnl) ? `（约 ${pnlSign}${pnl.toFixed(2)} ${task.quoteAsset}）` : '';
  if (spread >= 0) {
    return { text: `实现价差 ${sign}${task.realizedSpread} ${task.quoteAsset}${pnlPart}`, tone: 'mint' };
  }
  return { text: `实现价差 ${task.realizedSpread} ${task.quoteAsset}${pnlPart}`, tone: 'amber' };
}
