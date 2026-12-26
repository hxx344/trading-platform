import { addressHash } from './store.ts';
import { ExplorerRateLimitError, type EthereumSyncOptions } from './ethereum-sync.ts';
import { maskEvmAddress, type OnchainTxRow, type SyncCursorRecord } from './types.ts';

export function emptyWalletRow(opts: EthereumSyncOptions, txHash: string, blockNumber: number, tsMs: number): OnchainTxRow {
  return {
    walletHash: addressHash(opts.address), walletRef: maskEvmAddress(opts.address), txHash, tsMs, blockNumber,
    protocol: 'morpho_blue', action: 'event', txStatus: 1, toAddress: null, methodId: null,
    usdcDelta: 0, apxDelta: 0, apyDelta: 0, otherTokenFlowsJson: '{}', ccipFlagged: false,
    ethGasEth: 0, gasUsd: 0, ethPriceUsd: null,
    automatedSource: opts.dedupKeys.flashLoopTxHashes?.has(txHash) ? 'apyx-flash-loop'
      : opts.dedupKeys.txHashes.has(txHash) ? 'apyx-exec' : null,
  };
}

export type Page = { from: number; last: number; firstMs: number; rows: OnchainTxRow[]; more: boolean; endMs?: number; boundary?: string[] };

// 按多重集核对，避免无 logIndex 的同额拆单被误判为重复。
export function verifyBoundary(known: readonly string[], received: readonly string[]) {
  const counts = new Map<string, number>();
  for (const value of received) counts.set(value, (counts.get(value) ?? 0) + 1);
  for (const value of known) {
    const available = counts.get(value) ?? 0;
    if (!available) throw new Error('回补缺少上一页边界');
    counts.set(value, available - 1);
  }
}

// 各数据源可能相差许多块。提交区间必须复现所有已见证据，远端区间逐项保留历次最大出现次数。
export function carryEvidence(known: readonly string[], observed: readonly string[], last: number, head: number) {
  const height = (key: string) => Number(key.split(':', 1)[0]);
  const pending = observed.filter(key => height(key) > last);
  const counts = new Map<string, number>();
  for (const key of observed) counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const key of known) {
    const block = height(key);
    if (!Number.isSafeInteger(block) || block > head) throw new Error('区块早于已读证据');
    const remaining = counts.get(key) ?? 0;
    if (remaining > 0) counts.set(key, remaining - 1);
    else if (block <= last) throw new Error('回补缺少已读流水');
    else pending.push(key);
  }
  return pending;
}

export async function runWalletStream(opts: EthereumSyncOptions, name: 'eth:wallet' | 'eth:debt' | 'bsc:wallet',
  endMs: number, read: (prev: SyncCursorRecord) => Promise<Page | null>) {
  const walletHash = addressHash(opts.address), streamKey = name + ':' + walletHash;
  const attempt = opts.now();
  const prev: SyncCursorRecord = opts.store.getCursor(streamKey) ?? {
    streamKey, strategy: 'apyx-onchain-arb', venue: name === 'bsc:wallet' ? 'bsc' : 'ethereum',
    accountRef: maskEvmAddress(opts.address), walletHash, cursorMs: 0, cursorBlock: 0, coveredFromMs: 0,
    lastSuccessAt: null, lastAttemptAt: 0, cooldownUntil: 0, status: 'idle', truncated: false,
    recordCount: 0, errorSummary: null,
  };
  if (prev.cooldownUntil > attempt) return;
  try {
    if (!opts.store.getCursor(streamKey)) opts.store.upsertCursor(prev);
    const page = await read(prev);
    opts.signal?.throwIfAborted();
    if (!page) {
      opts.store.upsertCursor({ ...prev, lastAttemptAt: attempt, status: 'partial', truncated: true,
        errorSummary: '正在按时间倒序核对 BSC 历史，下一轮继续' });
      return;
    }
    const added = name === 'bsc:wallet' && page.rows.length > prev.recordCount;
    if (page.last < prev.cursorBlock || page.more && page.last === prev.cursorBlock && !added || endMs < prev.cursorMs)
      throw new Error('钱包回补未前进');
    const first = Math.min(prev.walletFirstMs || Infinity, page.firstMs || Infinity);
    opts.store.saveWalletPage({
      ...prev, cursorBlock: page.last, cursorMs: page.more ? 0 : (page.endMs ?? endMs), lastAttemptAt: attempt,
      walletFirstMs: Number.isFinite(first) ? first : 0, lastSuccessAt: opts.now(), cooldownUntil: 0,
      status: page.more ? 'partial' : 'ok', truncated: page.more,
      errorSummary: page.more ? '已从首笔回补至区块 ' + page.last + '，下轮继续' : null,
    }, page.from, page.rows, page.boundary);
  } catch (error) {
    if (opts.signal?.aborted && opts.signal.reason?.name !== 'TimeoutError') return;
    const limited = error instanceof ExplorerRateLimitError;
    const label = name === 'eth:debt' ? 'Morpho 借还事件' : name === 'bsc:wallet' ? 'BSC 流水或 CCIP 消息' : 'Ethereum 流水或 LP 回执';
    opts.store.upsertCursor({ ...prev, lastAttemptAt: attempt, status: limited ? 'rate_limited' : 'error',
      cooldownUntil: limited ? attempt + 60_000 : 0,
      errorSummary: label + (limited ? '限流，冷却后续读' : '未核全，保留进度，下轮重试') });
  }
}
