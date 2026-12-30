import type { Intent } from './types.ts';

export const MAKER_MODES = {
  maker: { tif: 'POC', prefix: 'koru-m-', cxPrefix: 'cx-m-', label: '普通 Maker' },
  rpi: { tif: 'RPI', prefix: 'koru-r-', cxPrefix: 'cx-r-', label: 'RPI' },
} as const;
export type MakerMode = keyof typeof MAKER_MODES;
export type MakerTif = typeof MAKER_MODES[MakerMode]['tif'];
export const isMakerMode = (mode: unknown): mode is MakerMode => mode === 'maker' || mode === 'rpi';
export const isFokMode = (mode: unknown): mode is 'fok' | undefined => mode === undefined || mode === 'fok';
export const isMakerTif = (tif: unknown): tif is MakerTif => tif === 'POC' || tif === 'RPI';
export const incremental = (tif: unknown): tif is MakerTif | 'IOC' => isMakerTif(tif) || tif === 'IOC';
export const isMarketOrder = (intent?: Pick<Intent, 'orderType'> | null) => intent?.orderType === 'MARKET';
export const isIncrementalOrder = (intent?: Pick<Intent, 'tif' | 'orderType'> | null) =>
  incremental(intent?.tif) || isMarketOrder(intent);

// Reserve even malformed batch references so they never fall through to FOK matching.
export const batchPrefix = /^(?:koru|cx)-[mri]-/;
export const rebalancePrefix = /^cx-reb-/;
const BATCH_ID = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const idPattern = new RegExp(`^${BATCH_ID}$`);
const iocPattern = new RegExp(`^(?:koru|cx)-i-(${BATCH_ID})-[0-9a-f]{16}$`);
const rollbackPattern = new RegExp(`^cx-br-(${BATCH_ID})-[0-9a-f]{16}$`);
const reducePattern = new RegExp(`^cx-br-${BATCH_ID}$`);
const balanceHedgePattern = new RegExp(`^cx-bh-${BATCH_ID}$`);
const koruFokPattern = new RegExp(`^koru-f-(${BATCH_ID})$`);
export const adlRebalancePrefix = new RegExp(`^cx-reb-adl-${BATCH_ID}$`);
export const isRebalanceOrderText = (text: string) => rebalancePrefix.test(text);
export const isAdlRebalanceOrderText = (text: string) => adlRebalancePrefix.test(text);
// Delayed hedges and balance orders are FOK even on a maker job. Legacy
// dual-FOK jobs may omit the TIF. Never archive a maker/IOC/market hedge or rebalance as missing FOK.
export function isJobFok(mode: unknown, intent: Pick<Intent, 'tif' | 'text' | 'orderType'>) {
  if (isMarketOrder(intent) || batchPrefix.test(intent.text) || rebalancePrefix.test(intent.text)) return false;
  if (isFokMode(mode)) return intent.tif === undefined || intent.tif === 'FOK';
  return isMakerMode(mode) && intent.tif === 'FOK' && /^(?:koru|cx)-(?:h|br|bh)-/.test(intent.text);
}
export function makerBatch(text: string, tif: unknown) {
  if (!isMakerTif(tif)) return;
  const mode = tif === 'POC' ? 'maker' : 'rpi';
  const { prefix, cxPrefix } = MAKER_MODES[mode];
  for (const p of [prefix, cxPrefix]) {
    if (!text.startsWith(p)) continue;
    const id = text.slice(p.length);
    if (idPattern.test(id)) return { mode, id, prefix: p.startsWith('cx-') ? 'cx' : 'koru' } as const;
  }
}
export const iocBatch = (text: string) => text.match(iocPattern)?.[1];

export const isGenericLimitIoc = (intent: Intent) => intent.tif === 'IOC' &&
  (intent.orderType ?? 'LIMIT') === 'LIMIT' && intent.text.startsWith('cx-i-') && !!iocBatch(intent.text);

export const isGenericFirstText = (text: string) => /^cx-[mrf]-/.test(text);
export const isGenericFirstOfBatch = (text: string, batch: string) =>
  isGenericFirstText(text) && text.slice(5) === batch;

// 兼容旧对冲原号。前缀用于发现证据，不能据此认定是可交接的限价 IOC。
export const isGenericHedgeText = (text: string, batch?: string) =>
  /^cx-[ih]-/.test(text) && (batch === undefined || text.slice(5).startsWith(batch + '-'));

// 手动平衡也用 cx-br-，只有批号和子单后缀都完整才属于自动回退。
export function isGenericRollbackText(text: string, batch?: string) {
  const rollback = rollbackPattern.exec(text);
  return !!rollback && (batch === undefined || rollback[1] === batch);
}

export function isGenericChildOrder(text: string, batch?: string) {
  return isGenericHedgeText(text, batch) || isGenericRollbackText(text, batch);
}

export const isGenericBatchOrder = (text: string) => isGenericFirstText(text) || isGenericChildOrder(text);

export const isGenericReduceText = (text: string) => reducePattern.test(text) || isGenericRollbackText(text);
export const isGenericBalanceHedgeText = (text: string) => balanceHedgePattern.test(text);

export const koruFokBatch = (text: string) => koruFokPattern.exec(text)?.[1];
export function koruBalanceKind(text: string) {
  if (/^koru-br-/.test(text)) return 'reduce';
  if (/^koru-bh-/.test(text)) return 'hedge';
}

// 任一客户号命中都须核对本单。两字段互相矛盾时另由来源校验否决。
export const mentionsOrderText = (row: Record<string, unknown>, text: string) =>
  row.text === text || row.client_order_id === text;
