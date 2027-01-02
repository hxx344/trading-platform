import type { Runtime } from './execution.ts';
import { historyRepairBatches } from './history-repairs.ts';
import { digest, type ExecutionRecord, type Book } from './ledger.ts';
import { parseSymbolInfo } from './pair.ts';
import type { Credentials, Order, PairConfig, ShortVenue, CrossExClient } from './types.ts';

export const fingerprint = ({ key, secret }: Credentials) => digest(JSON.stringify([key, secret]));
export const sessionScope = (subject: string) => digest('crossex:page:' + subject);
export const reason = (error: unknown) => error instanceof Error && /^(CrossEx|请先在 CrossEx|同一 CrossEx|持仓与实时杠杆)/.test(error.message)
  ? error.message : 'CrossEx 请求失败，请核对账户、权限与网络';

export type ServiceClient = (guard?: () => void, extraSymbols?: readonly string[], viewPair?: PairConfig) => CrossExClient;

// 读取仍通过引擎的 UID 锁、绑定校验和在途证据登记。各查询只持有本实例的缓存。
export interface ServiceReads {
  book: Book;
  dir: string;
  ready: Promise<void>;
  now: () => number;
  client: ServiceClient;
  connected: () => Credentials;
  blocked: () => boolean;
  currentActivePair: () => PairConfig;
  reads: Runtime['reads'];
}

// 账户记录覆盖全部组合，按各自的结算顺序核对补单。单组持仓校准只取本组 rows。
export function repairs(groups: Map<string, ExecutionRecord[]>, orders: readonly Order[]) {
  const links: Record<string, string> = {};
  for (const rows of groups.values()) Object.assign(links, historyRepairBatches(rows, orders));
  return links;
}

export const normL205Sym = (sym: string) => {
  const p = parseSymbolInfo(sym);
  return p ? `${p.base}${p.quote}` : 'KORUUSDT';
};
export type GuardL205 = (
  short: ShortVenue, notionalUsd: number | null, reserve: boolean, pair?: PairConfig, singleMargin?: string,
  purpose?: 'new-risk' | 'hedge',
) => (() => void) | void;
