import { bindMarketOperations } from './module-capabilities.ts';
import { fundingRankingCheckpoint } from '../funding-ranking/checkpoint.ts';
import { rankFunding, type FundingRankingFeed } from '../funding-ranking/rank.ts';
import { FUNDING_RANKING_OPERATION, type FundingRankingSnapshot } from '../funding-ranking/snapshot.ts';
import { MarketError, type MarketOperations } from './protocol.ts';

const IDLE_MS = 60_000;
const CHECKPOINT_INTERVAL_MS = 30_000;
const CHECKPOINT_MAX_AGE_MS = 24 * 60 * 60_000;

export function createFundingRankingData({ feed, directory, now = Date.now, log = line => process.stderr.write(line + '\n') }:
  { feed: FundingRankingFeed; directory?: string; now?: () => number; log?: (line: string) => void }): MarketOperations {
  const checkpoint = directory ? fundingRankingCheckpoint(directory, log) : null;
  let retained: (() => void) | null = null;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let loading: Promise<void> | undefined;
  let last: FundingRankingSnapshot | null = null;
  let lastWriteAt = -Infinity;
  let writing: Promise<void> | null = null;
  let closed = false;

  function release(): void {
    clearTimeout(idle);
    retained?.();
    retained = null;
  }

  return bindMarketOperations('fundingRanking', { call: 'required', close: 'required' }, {
    async call(op, input, signal) {
      if (op !== FUNDING_RANKING_OPERATION) throw new MarketError('未知公开行情操作', 404);
      if (input !== null) throw new MarketError('资金费率排行请求字段无效', 400);
      signal.throwIfAborted();
      if (closed) throw new MarketError('行情服务暂不可用');
      retained ??= feed.retain();
      clearTimeout(idle);
      idle = setTimeout(release, IDLE_MS);
      idle.unref();
      if (checkpoint) {
        loading ??= checkpoint.load().then(saved => { last = saved; });
        await loading;
      }
      signal.throwIfAborted();
      if (closed) throw new MarketError('行情服务暂不可用');
      const at = now();
      const current = rankFunding(feed.read(), at);
      if (current.rows.length) {
        last = current;
        if (checkpoint && !writing && (at - lastWriteAt >= CHECKPOINT_INTERVAL_MS || at < lastWriteAt)) {
          lastWriteAt = at;
          writing = checkpoint.save(current).finally(() => { writing = null; });
        }
        return current;
      }
      if (last && at >= last.generatedAt && at - last.generatedAt <= CHECKPOINT_MAX_AGE_MS) return { ...last, status: 'snapshot' };
      return current;
    },
    close() { closed = true; release(); },
  });
}
