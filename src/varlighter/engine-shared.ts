import { VarLighterError } from './errors.ts';
import type { LiveStream } from './feeds.ts';
import type { LegInfo, LiveVenue, MarketSpec } from './model.ts';
import type { SourceState } from './views.ts';

export const VAR_POLL_MS = 60_000;
/** 两腿都是行情流的配对：检查间隔、启用或有持仓的采样间隔、其余的采样间隔。 */
export const LIVE_TICK_MS = 1_000, LIVE_ACTIVE_MS = 5_000, LIVE_IDLE_MS = 20_000;
/** 到期判断的余量：每秒一检查时不会因为毫秒抖动拖成 6 秒、21 秒一条。 */
export const LIVE_SLACK_MS = 500;
/** 自动配置：推荐参数所用的统计每这么久重算一次，样本窗口取基线窗口、最长这么多小时。 */
export const AUTO_REFRESH_MS = 10 * 60_000, AUTO_WINDOW_MAX_HOURS = 72;

/** 场所账户每分钟读一次，超过三分钟没读到新的就不算数。 */
export const ACCOUNT_POLL_MS = 60_000;
export const ACCOUNT_STALE_MS = 3 * 60_000;
/** 账户成交、资金费与盈亏历史每 3 分钟拉一次；10 分钟未更新标过期。 */
export const ACCOUNT_HISTORY_POLL_MS = 3 * 60_000;
export const ACCOUNT_HISTORY_STALE_MS = 10 * 60_000;
/** 账户权益快照落盘最小间隔（5 分钟）。 */
export const ACCOUNT_SNAPSHOT_GAP_MS = 5 * 60_000;
/** 页面手动触发账户刷新的最短冷却。 */
export const ACCOUNT_MANUAL_REFRESH_COOLDOWN_MS = 10_000;

export const KEY_HINT = '配对键无效（应为「场所:代码|场所:代码」，如 var:AAPL|rh:AAPL）';
export const reject = (code: string, message: string, status = 400): never => { throw new VarLighterError(status, code, message); };
export const message = (error: unknown) => error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
export const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
export const dayStart = (time: number) => Math.floor(time / 86_400_000) * 86_400_000;

/** 一个行情流场所的运行状态：行情流（没有配对用到时为 null）、目录与订阅完整盘口的腿（最近一次取到的快照与原因）。 */
export interface VenueRuntime {
  venue: LiveVenue; stream: LiveStream | null; markets: MarketSpec[]; bySymbol: Map<string, MarketSpec>; catalog: SourceState; nextCatalog: number;
  depth: Map<string, DepthEntry>;
  /** 行情流此刻订着完整盘口的市场：depth 里的腿，加上逐笔录制用空余名额订的（第 50 节）。 */
  tickIds: Set<number>;
}
export interface DepthEntry { leg: LegInfo; at: number | null; error: string | null }
