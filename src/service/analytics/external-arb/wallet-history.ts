import { APYX_CONTRACTS, MORPHO_APY_USDC_MARKET_ID } from '../../../apyx/contracts.ts';
import { addressHash } from './store.ts';
import { blockAt, classifyAndBuildOnchainTxs, explorerProviders, explorerResult, ExplorerRateLimitError,
  readWalletWindow, sleep, type EthereumSyncOptions } from './ethereum-sync.ts';
import { DEBT_TOPICS, readDebtEvent } from './morpho-interest.ts';
import { receipts, resolvePosition } from './wallet-receipts.ts';
import { runWalletStream, emptyWalletRow, verifyBoundary, type Page } from './wallet-page.ts';
import { type OnchainTxRow, type SyncCursorRecord } from './types.ts';
import { syncBridgeHistory } from './bsc-history.ts';

async function debtPage(opts: EthereumSyncOptions, from: number, head: number): Promise<Page> {
  const owner = '0x' + opts.address.slice(2).toLowerCase().padStart(64, '0');
  const found: ReturnType<typeof readDebtEvent>[] = [];
  let last = head;
  for (const kind of ['borrow', 'repay', 'liquidate'] as const) {
    const idx = kind === 'borrow' ? '2' : '3';
    let ok = false, limited = false;
    for (const provider of explorerProviders(opts.etherscanApiKey)) {
      await sleep(opts.spacingMs ?? 400, opts.signal);
      try {
        const result = await explorerResult(provider.base, new URLSearchParams({
          ...provider.extra, module: 'logs', action: 'getLogs', address: APYX_CONTRACTS.morphoBlue,
          fromBlock: String(from), toBlock: String(last), page: '1', offset: '1000',
          topic0: DEBT_TOPICS[kind], topic1: MORPHO_APY_USDC_MARKET_ID, ['topic' + idx]: owner,
          topic0_1_opr: 'and', ['topic1_' + idx + '_opr']: 'and', ['topic0_' + idx + '_opr']: 'and',
        }), opts.fetcher, opts.signal);
        if (!Array.isArray(result)) continue;
        const events = result.map(log => readDebtEvent(log, kind, opts.address));
        if (events.some((ev, i) => ev.blockNumber < from || ev.blockNumber > last
          || i > 0 && ev.blockNumber < events[i - 1]!.blockNumber)) continue;
        if (events.length >= 1000) {
          if (events.at(-1)!.blockNumber <= from) continue;
          last = events.at(-1)!.blockNumber - 1;
        }
        found.push(...events);
        ok = true;
        break;
      } catch (e) {
        opts.signal?.throwIfAborted();
        if (e instanceof ExplorerRateLimitError) limited = true;
      }
    }
    if (!ok) throw limited ? new ExplorerRateLimitError() : new Error('Morpho 事件读取未完成');
  }
  const seen = new Set<string>();
  const byTx = new Map<string, OnchainTxRow>();
  for (const ev of found.sort((a, b) => a.blockNumber - b.blockNumber || a.event.logIndex - b.event.logIndex)) {
    if (ev.blockNumber > last) continue;
    const key = ev.blockNumber + ':' + ev.event.logIndex;
    if (seen.has(key)) throw new Error('Morpho 日志编号重复');
    seen.add(key);
    const row = byTx.get(ev.txHash) ?? emptyWalletRow(opts, ev.txHash, ev.blockNumber, ev.tsMs);
    if (row.blockNumber !== ev.blockNumber || row.tsMs !== ev.tsMs
      || row.txIndex !== undefined && row.txIndex !== ev.txIndex) throw new Error('Morpho 交易证据冲突');
    row.txIndex = ev.txIndex;
    (row.debtEvents ??= []).push(ev.event);
    byTx.set(ev.txHash, row);
  }
  const rows = [...byTx.values()];
  const boundary = (block: number) => found.filter(e => e.blockNumber === block).map(e => addressHash(JSON.stringify(e)));
  verifyBoundary(opts.store.historyResume('eth:debt:' + addressHash(opts.address))?.boundaryKeys ?? [], boundary(from));
  return { rows, from, last, firstMs: rows[0]?.tsMs ?? 0, more: last < head, boundary: boundary(last + 1) };
}

async function ethPage(opts: EthereumSyncOptions, from: number, head: number): Promise<Page> {
  if (opts.store.hasLegacyAfter(addressHash(opts.address), head + 20)) throw new Error('浏览器区块早于已知钱包历史');
  const batch = await readWalletWindow(opts, from, head, true);
  if (batch.nftFailed) throw new Error('NFT 流水缺失');
  verifyBoundary(opts.store.historyResume('eth:wallet:' + addressHash(opts.address))?.boundaryKeys ?? [], batch.boundary(from));
  let last = batch.truncated ? batch.nextCursorBlock : head;
  // 早期的单边建仓可能在首次代币转账之前，不能按当前页内的活跃期丢弃。
  const built = classifyAndBuildOnchainTxs({
    ...batch, walletAddress: opts.address, dedupKeys: opts.dedupKeys,
    priorHasHistory: true, replay: true, ethPriceUsd: opts.getEthPriceUsd?.() ?? null,
  }).sort((a, b) => a.blockNumber - b.blockNumber);
  const lp = built.filter(row => row.txStatus === 1 && !row.automatedSource
    && (row.protocol === 'uniswap_v4' || row.protocol === 'uniswap_v3' || row.protocol === 'pancake_v3')
    && row.action !== 'swap');
  // 保持单轮网络和内存预算，整块续读，不拆同一块的多笔变动。
  if (lp.length > 64) last = Math.min(last, lp[64]!.blockNumber - 1);
  if (last < from) throw new Error('单块仓位变动超出预算');
  const need = lp.filter(row => row.blockNumber <= last);
  const proofs = await receipts(opts, 'ethereum', need.map(r => r.txHash));
  for (const row of need) resolvePosition(row, proofs.get(row.txHash)!);
  let firstMs = 0;
  for (const list of [batch.tokenTransfers, batch.normalTxs, batch.nftTransfers]) {
    for (const row of list) if (row.blockNumber <= last && row.timeStamp) {
      firstMs = Math.min(firstMs || Infinity, row.timeStamp * 1000);
    }
  }
  const rows = built.filter(r => r.blockNumber <= last);
  return { rows, from, last, firstMs, more: batch.truncated || last < head, boundary: batch.boundary(last + 1) };
}

export async function syncWalletHistory(opts: EthereumSyncOptions): Promise<void> {
  const endMs = Math.floor(opts.now() / 60_000) * 60_000 - 60_000;
  const bounds = async (prev: SyncCursorRecord) => {
    const head = opts.blockCache?.get(endMs) ?? await blockAt(endMs, opts);
    opts.blockCache?.set(endMs, head);
    if (head < prev.cursorBlock) throw new Error('Ethereum 区块倒退');
    const from = prev.truncated ? prev.cursorBlock + 1 : Math.max(0, prev.cursorBlock - 20);
    return { from, head };
  };
  await runWalletStream(opts, 'eth:debt', endMs, async prev => {
    const { from, head } = await bounds(prev);
    return debtPage(opts, from, head);
  });
  if (opts.signal?.aborted) return;
  await runWalletStream(opts, 'eth:wallet', endMs, async prev => {
    const { from, head } = await bounds(prev);
    return ethPage(opts, from, head);
  });
  if (opts.signal?.aborted) return;
  const hash = addressHash(opts.address);
  if (opts.store.getCursor('bsc:wallet:' + hash) || opts.store.walletEvents('eth:wallet:' + hash).some(r => r.ccipFlagged)) {
    await syncBridgeHistory(opts, endMs);
  }
}
