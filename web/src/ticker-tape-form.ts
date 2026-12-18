// 工作台底部行情滚动条设置表单纯逻辑（零 DOM / React 依赖，供弹窗与单测共用）。
import {
  MAX_CUSTOM_TICKER_SYMBOLS,
  TICKER_SECTIONS,
  normalizeTickerSymbolInput,
  type TickerAvailableSymbol,
  type TickerSectionId,
  type TickerSpeedProfile,
  type TickerTapeConfigFields,
  type TickerTapeConfigSaveInput,
} from '../../src/ticker-tape.ts';

export interface TickerTapeDraft {
  sections: Record<TickerSectionId, boolean>;
  symbols: string[];
  autoImportPositions: boolean;
  pinPositionsFirst: boolean;
  markPositions: boolean;
  speed: TickerSpeedProfile;
}

export const SECTION_META: readonly { id: TickerSectionId; label: string; hint: string }[] = [
  { id: 'perpetual', label: '永续 / 股票合约', hint: '核心永续、自选品种与持仓自动导入' },
  { id: 'optionsIv', label: '期权 DVOL', hint: 'BTC / ETH 隐含波动率指数' },
  { id: 'oil', label: '原油 BZ', hint: '布伦特原油与 BZ-CL 价差' },
  { id: 'goldoil', label: '黄金 / 金油比', hint: 'XAU 与黄金/原油比值' },
  { id: 'hynix', label: '海力士 SKH', hint: 'SKH 价格与跨市场溢价' },
  { id: 'anthropic', label: 'Anthropic ANT', hint: 'ANT 价格与溢价' },
];

export const SPEED_OPTIONS: readonly { value: TickerSpeedProfile; label: string }[] = [
  { value: 'slow', label: '慢速' },
  { value: 'normal', label: '标准' },
  { value: 'fast', label: '快速' },
];

export function draftFromConfig(config: TickerTapeConfigFields): TickerTapeDraft {
  return {
    sections: { ...config.sections },
    symbols: [...config.symbols],
    autoImportPositions: config.autoImportPositions,
    pinPositionsFirst: config.pinPositionsFirst,
    markPositions: config.markPositions,
    speed: config.speed,
  };
}

export function isDraftDirty(draft: TickerTapeDraft, server: TickerTapeConfigFields): boolean {
  if (
    draft.autoImportPositions !== server.autoImportPositions
    || draft.pinPositionsFirst !== server.pinPositionsFirst
    || draft.markPositions !== server.markPositions
    || draft.speed !== server.speed
  ) {
    return true;
  }
  for (const key of TICKER_SECTIONS) {
    if (draft.sections[key] !== server.sections[key]) return true;
  }
  if (draft.symbols.length !== server.symbols.length) return true;
  for (let i = 0; i < draft.symbols.length; i++) {
    if (draft.symbols[i] !== server.symbols[i]) return true;
  }
  return false;
}

export function toggleDraftSection(draft: TickerTapeDraft, section: TickerSectionId): TickerTapeDraft {
  return {
    ...draft,
    sections: { ...draft.sections, [section]: !draft.sections[section] },
  };
}

export function addDraftSymbol(draft: TickerTapeDraft, raw: string): { draft: TickerTapeDraft; error: string | null } {
  const symbol = normalizeTickerSymbolInput(raw);
  if (!symbol) {
    return { draft, error: '代码仅支持 1–20 位字母、数字及 . _ -（例如 BTC、HYPE、NVDA）' };
  }
  if (draft.symbols.includes(symbol)) {
    return { draft, error: `${symbol} 已在自选列表中` };
  }
  if (draft.symbols.length >= MAX_CUSTOM_TICKER_SYMBOLS) {
    return { draft, error: `自选品种最多保留 ${MAX_CUSTOM_TICKER_SYMBOLS} 个，请先移除部分条目` };
  }
  return {
    draft: { ...draft, symbols: [...draft.symbols, symbol] },
    error: null,
  };
}

export function removeDraftSymbol(draft: TickerTapeDraft, symbol: string): TickerTapeDraft {
  if (!draft.symbols.includes(symbol)) return draft;
  return {
    ...draft,
    symbols: draft.symbols.filter(item => item !== symbol),
  };
}

export function moveDraftSymbol(draft: TickerTapeDraft, index: number, delta: -1 | 1): TickerTapeDraft {
  const target = index + delta;
  if (index < 0 || index >= draft.symbols.length || target < 0 || target >= draft.symbols.length) {
    return draft;
  }
  const next = [...draft.symbols];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved!);
  return { ...draft, symbols: next };
}

export function filterAvailableSymbols(
  catalog: readonly TickerAvailableSymbol[],
  query: string,
  selected: readonly string[],
  limit = 24,
): TickerAvailableSymbol[] {
  const selectedSet = new Set(selected);
  const needle = query.trim().toUpperCase();
  const matched: TickerAvailableSymbol[] = [];
  for (const item of catalog) {
    if (selectedSet.has(item.symbol)) continue;
    if (needle && !item.symbol.includes(needle)) continue;
    matched.push(item);
    if (matched.length >= limit) break;
  }
  return matched;
}

export function buildSavePayload(draft: TickerTapeDraft, expectedRevision: number): TickerTapeConfigSaveInput {
  return {
    expectedRevision,
    sections: { ...draft.sections },
    symbols: [...draft.symbols],
    autoImportPositions: draft.autoImportPositions,
    pinPositionsFirst: draft.pinPositionsFirst,
    markPositions: draft.markPositions,
    speed: draft.speed,
  };
}
