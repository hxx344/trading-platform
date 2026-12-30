// Copied from project_aggregation modules/asset/lib/asset-values.ts at 0014655. The calculation is unchanged.
import type { Asset, Connection, FxStatus } from './types.ts';

type ValuedRow = { value: number | null; mode?: string | null; quantity?: number | null };
export const UNKNOWN_QUANTITY_ERROR = '持仓数量未知，请填写数量后计算估值';

export function knownAssetValue(row: ValuedRow): number | null {
  // Old quote refreshes coerced an unknown market quantity to a zero value.
  if (row.mode === 'market' && row.quantity === null && row.value === 0) return null;
  return typeof row.value === 'number' && Number.isFinite(row.value) ? row.value : null;
}

/** Same missing-value rule for JSON projections; row must be an internal SQL expression. */
export function missingValueSql(row: string) {
  return `(COALESCE(json_type(${row}, '$.value'), 'null') NOT IN ('integer','real') OR (json_extract(${row}, '$.mode') = 'market' AND json_type(${row}, '$.quantity') = 'null' AND json_extract(${row}, '$.value') = 0))`;
}

export function sumKnownValues(rows: readonly ValuedRow[]) {
  let total = 0, missingValues = 0;
  for (const row of rows) {
    const value = knownAssetValue(row);
    if (value !== null) total += value;
    else missingValues++;
  }
  return { total, missingValues, partial: missingValues > 0 };
}

type WorkbookRow = ValuedRow & { price?: number | null; formula?: unknown };
const blankWorkbookFields = ['value', 'quantity', 'price', 'formula'] as const;

/** A workbook cell with no value, quantity, price or formula was not held that day; the sheet total counts it as 0. */
export function knownWorkbookValue(row: WorkbookRow): number | null {
  return blankWorkbookFields.every(key => row[key] === null || row[key] === undefined) ? 0 : knownAssetValue(row);
}

export function sumWorkbookValues(rows: readonly WorkbookRow[]) {
  return sumKnownValues(rows.map(row => ({ value: knownWorkbookValue(row) })));
}

/** SQL form of knownWorkbookValue() === null; row must be an internal SQL expression. */
export function workbookMissingValueSql(row: string) {
  const blank = blankWorkbookFields.map(key => `COALESCE(json_type(${row}, '$.${key}'), 'null') = 'null'`).join(' AND ');
  return `(${missingValueSql(row)} AND NOT (${blank}))`;
}

export const SNAPSHOT_SOURCE_MAX_AGE_MS = 15 * 60_000;
/** EVM wallets are normally read every 30 minutes, so their snapshot freshness matches the page's 45-minute threshold. */
export const EVM_SNAPSHOT_MAX_AGE_MS = 45 * 60_000;

const EXCHANGE_MODES = ['bybit', 'aster', 'binance', 'okx', 'gate', 'bitget', 'variational', 'hyperliquid', 'rh-lighter'] as const;
type ExchangeConnections = Record<(typeof EXCHANGE_MODES)[number], Pick<Connection, 'configured'>>;

/** Exchanges whose credentials are currently saved; Aster counts as configured while any account is. */
export function configuredExchanges(connections: ExchangeConnections): string[] {
  return EXCHANGE_MODES.filter(mode => connections[mode].configured);
}

/**
 * An exchange row with no saved connection keeps its workbook or last synced valuation and is no longer
 * expected to refresh, so its age and previous error do not make the snapshot partial; an unknown value still does.
 * Without connection context every non-manual row stays subject to the freshness check.
 */
export function snapshotValues(assets: readonly Asset[], fxStatus: Pick<FxStatus, 'error'>, now = Date.now(), connected?: readonly string[]) {
  const values = sumKnownValues(assets);
  const retained = (asset: Asset) => connected !== undefined && (EXCHANGE_MODES as readonly string[]).includes(asset.mode) && !connected.includes(asset.mode);
  const partial = values.partial || !!fxStatus.error || assets.some(asset => asset.mode !== 'manual' && !retained(asset) &&
    (!!asset.error || !Number.isFinite(Date.parse(asset.updatedAt)) || now - Date.parse(asset.updatedAt) >
      (asset.mode === 'evm-wallet' ? EVM_SNAPSHOT_MAX_AGE_MS : SNAPSHOT_SOURCE_MAX_AGE_MS)));
  return { ...values, partial };
}

export function quantityValue(quantity: number | null, price: number | null) {
  return quantity === null || price === null ? null : quantity * price;
}

export function withMarketQuantity(asset: Asset, quantity: number | null): Asset {
  const unknown = quantity === null;
  return {
    ...asset, quantity, value: quantityValue(quantity, asset.price),
    status: asset.status.replace(' · 数量待填写', '') + (unknown ? ' · 数量待填写' : ''),
    error: unknown ? UNKNOWN_QUANTITY_ERROR : asset.error === UNKNOWN_QUANTITY_ERROR ? undefined : asset.error,
  };
}

export function refreshMarketAsset(asset: Asset, quote: { price: number; at: string; source: string }): Asset {
  return withMarketQuantity({
    ...asset, price: quote.price, updatedAt: quote.at, status: quote.source + ' · 实时单价', error: undefined,
  }, asset.quantity);
}
