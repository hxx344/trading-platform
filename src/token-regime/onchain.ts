import type { TokenRegimeClients } from './clients.ts';
import {
  normalizeEvmAddress, sanitizeTokenRegimeError, TOKEN_REGIME_LOG_CHUNK_BLOCKS,
  TOKEN_REGIME_LOG_MAX_CHUNKS_PER_POLL, TOKEN_REGIME_LOG_OVERLAP_BLOCKS,
} from './contracts.ts';
import type { OnchainScanCursor, TokenRegimeStore } from './store.ts';
import {
  classifyTransferFlow,
  type AddressTagRecord,
  type FlowCoverage,
  type OnchainTransferRecord,
  type TokenChainBinding,
  type WatchedTokenRecord,
} from './types.ts';

const HOUR = 3_600_000;
const HEAD_FRESH_MS = 5 * 60_000;

// 失败时从 120 块逐级降至 40、10、3。恢复时对 3 块和 10 块两档都先增加
// 同跨度分片数量，再尝试更大的单片。避免单片限幅的节点每次成功后紧接着失败。
const MIN_BATCH = TOKEN_REGIME_LOG_OVERLAP_BLOCKS + 1;
const REDUCED_BATCH = Math.floor(TOKEN_REGIME_LOG_CHUNK_BLOCKS / 4);
export function logScanPlan(retryBlocks?: number | null) {
  const maxBlocks = TOKEN_REGIME_LOG_CHUNK_BLOCKS * TOKEN_REGIME_LOG_MAX_CHUNKS_PER_POLL;
  const budget = Math.max(MIN_BATCH, Math.min(retryBlocks ?? maxBlocks, maxBlocks));
  const chunkBlocks = [MIN_BATCH, REDUCED_BATCH, TOKEN_REGIME_LOG_CHUNK_BLOCKS]
    .find(size => budget <= size * TOKEN_REGIME_LOG_MAX_CHUNKS_PER_POLL) ?? TOKEN_REGIME_LOG_CHUNK_BLOCKS;
  return { budget, chunkBlocks };
}

function nextRetryBlocks(current: number | null | undefined, ok: boolean): number | null {
  if (!ok) {
    if (!current) return TOKEN_REGIME_LOG_CHUNK_BLOCKS;
    return current > REDUCED_BATCH ? REDUCED_BATCH : MIN_BATCH;
  }
  if (!current || current >= TOKEN_REGIME_LOG_CHUNK_BLOCKS) return null;
  if (current < REDUCED_BATCH) return Math.min(REDUCED_BATCH, current + MIN_BATCH);
  if (current < REDUCED_BATCH * TOKEN_REGIME_LOG_MAX_CHUNKS_PER_POLL) return current + REDUCED_BATCH;
  return TOKEN_REGIME_LOG_CHUNK_BLOCKS;
}

export function transferTags(tags: ReadonlyMap<string, AddressTagRecord>, tx: Pick<OnchainTransferRecord, 'chainId' | 'fromAddress' | 'toAddress'>) {
  const from = tags.get(`${tx.chainId}:${normalizeEvmAddress(tx.fromAddress)}`);
  const to = tags.get(`${tx.chainId}:${normalizeEvmAddress(tx.toAddress)}`);
  return {
    flowType: classifyTransferFlow(from?.tagType, to?.tagType),
    fromTagType: from?.tagType ?? null,
    fromLabel: from?.label ?? null,
    toTagType: to?.tagType ?? null,
    toLabel: to?.label ?? null,
    exchangeName: to?.exchangeName ?? from?.exchangeName ?? null,
  };
}

export function createOnchainTracker(store: TokenRegimeStore, clients: TokenRegimeClients, now: () => number) {
  // 写失败时即使 SQLite 无法记录错误也不再采信旧窗口。
  const writeFailures = new Map<string, string>();

  async function scan(
    tokenId: string, ch: TokenChainBinding, tags: ReadonlyMap<string, AddressTagRecord>, price: number | null,
    signal: AbortSignal, interrupted: () => boolean,
  ) {
    const { chainId, tokenAddress, decimals } = ch;
    const key = `${chainId}:${tokenAddress}`;
    let cursor: OnchainScanCursor;
    try {
      const prev = store.getOnchainCursor(chainId, tokenAddress);
      if (prev?.tokenId && prev.tokenId !== tokenId) return;
      cursor = {
        lastBlock: null, lastBlockHash: null, lastScanAt: null, lastError: null,
        ...prev, chainId, tokenAddress, tokenId, decimals,
      };
    } catch (error) {
      writeFailures.set(key, sanitizeTokenRegimeError(error));
      return;
    }

    try {
      const output = await clients.scanErc20Transfers({
        chainId, tokenAddress, decimals, signal,
        cursorBlock: cursor.lastBlock,
        cursorBlockHash: cursor.lastBlockHash,
        pendingStart: cursor.firstBlock,
        retryBlocks: cursor.retryBlocks,
        onColdStart(block) {
          if (interrupted()) throw new Error('轮询中止');
          cursor.firstBlock = block;
          store.upsertOnchainCursor(cursor);
        },
      });
      if (interrupted()) return;
      if (!output.ok || output.lastBlock === null) throw new Error(output.error || '链上扫描失败');
      const { firstBlock, firstBlockAt, lastBlock, lastBlockAt } = output;
      // 缩片后一次可能只回放重组区间的开头。先退到已重扫终点，余段在重新覆盖前不可见。
      const replay = output.reorgDetected && output.truncated;
      if (cursor.lastBlock !== null && ((lastBlock < cursor.lastBlock && !replay)
        || (firstBlock !== undefined && firstBlock > cursor.lastBlock + 1))) {
        throw new Error('扫描区间与上次游标不连续');
      }
      if (cursor.coveredTo && lastBlockAt && lastBlockAt < cursor.coveredTo && !output.reorgDetected) {
        throw new Error('链上来源时间倒退');
      }
      const next: OnchainScanCursor = {
        ...cursor, lastBlock, lastBlockHash: output.lastBlockHash, lastScanAt: now(),
        firstBlock: cursor.coveredFrom && cursor.firstBlock && firstBlock
          ? Math.min(cursor.firstBlock, firstBlock) : firstBlock ?? null,
        coveredFrom: firstBlockAt && lastBlockAt
          ? (firstBlock !== undefined && firstBlock <= (cursor.firstBlock ?? 0) ? firstBlockAt : cursor.coveredFrom ?? firstBlockAt)
          : null,
        coveredTo: lastBlockAt ?? null,
        truncated: output.truncated,
        retryBlocks: output.truncated ? nextRetryBlocks(cursor.retryBlocks, true) : null,
        endpointLabel: output.endpointLabel,
        lastError: null,
      };
      // 换绑或换精度后的旧流水可能跨越多轮。每轮覆盖新扫描区间，普通重叠块保留首次估值。
      const replaceFrom = output.reorgDetected || !cursor.coveredFrom || cursor.lastBlock === null
        ? firstBlock : cursor.lastBlock + 1;
      const rows = output.events.map(ev => {
        if (ev.chainId !== chainId || normalizeEvmAddress(ev.tokenAddress) !== tokenAddress
          || ev.blockNumber > lastBlock || (firstBlock !== undefined && ev.blockNumber < firstBlock)) {
          throw new Error('转账不属于当前扫描区间');
        }
        return {
          ...ev, tokenId, ...transferTags(tags, ev),
          usdValue: price !== null && price > 0 ? ev.amountTokens * price : null,
        };
      });
      // 同一交易可能被重排到更早区块，须先移除旧分叉余段，避免主键冲突吞掉它。
      store.commitOnchainScan(next, rows, replaceFrom, Math.max(lastBlock, cursor.lastBlock ?? 0));
      writeFailures.delete(key);
    } catch (error) {
      if (interrupted()) return;
      const lastError = sanitizeTokenRegimeError(error, '链上扫描失败');
      try {
        const retryBlocks = nextRetryBlocks(cursor.retryBlocks, false);
        store.upsertOnchainCursor({ ...cursor, lastError, retryBlocks });
      } catch {
        writeFailures.set(key, lastError);
      }
    }
  }

  function read(token: WatchedTokenRecord, at: number, recipients: string[], emit: boolean) {
    const coverage: FlowCoverage = { from: null, through: null, complete1h: false, complete24h: false, detail: '' };
    const unavailable = (detail: string) => ({ coverage: { ...coverage, detail }, window: null });
    if (!token.chains.length) return unavailable('未绑定链合约');
    try {
      let from = 0;
      let through = Infinity;
      let pending = false;
      let error: string | null = null;
      for (const ch of token.chains) {
        const cursor = store.getOnchainCursor(ch.chainId, ch.tokenAddress);
        if (!cursor || cursor.tokenId !== token.id || cursor.decimals !== ch.decimals) {
          return unavailable(cursor?.tokenId ? '链合约已有其他观察币采样或精度变化' : '尚无连续扫描记录');
        }
        error ??= writeFailures.get(`${ch.chainId}:${ch.tokenAddress}`) ?? cursor.lastError;
        if (!cursor.firstBlock || !cursor.lastBlock || !cursor.coveredFrom || !cursor.coveredTo
          || !cursor.lastBlockHash || !cursor.lastScanAt || cursor.coveredFrom > cursor.coveredTo
          || cursor.coveredTo > at + 60_000) {
          return unavailable(error || '尚无完整区块时间');
        }
        from = Math.max(from, cursor.coveredFrom);
        through = Math.min(through, cursor.coveredTo);
        pending ||= Boolean(cursor.truncated);
      }
      coverage.from = from;
      coverage.through = through;
      if (error) return unavailable(`扫描失败 · ${error}`);
      if (pending) return unavailable('正在补扫历史区块');
      if (at - through > HEAD_FRESH_MS || through > at + 60_000) return unavailable('区块时间过期或异常');
      if (through - from < HOUR) return unavailable('连续覆盖不足 1h');
      const config = emit ? store.getAlertConfig().config : null;
      const window = store.queryOnchainWindow(token.id, through, recipients, config?.enabled ? config.cexInflowSingleMinUsd : null);
      coverage.complete1h = window.missingUsd1h === 0;
      coverage.complete24h = through - from >= 24 * HOUR && window.missingUsd24h === 0;
      coverage.detail = coverage.complete24h ? '1h、24h 均完整'
        : !coverage.complete1h ? '1h 内有转账缺少价格'
          : window.missingUsd24h ? '1h 完整，24h 内有转账缺少价格' : '1h 完整，连续覆盖不足 24h';
      return { coverage, window };
    } catch (error) {
      return unavailable(`窗口读取失败 · ${sanitizeTokenRegimeError(error)}`);
    }
  }

  return { scan, read };
}
