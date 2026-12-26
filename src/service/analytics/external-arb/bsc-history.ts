import { anySignal } from '../../../any-signal.mjs';
import { eventTopic } from '../../../mev/codec.ts';
import { readJsonResponse } from '../../../vendor/response.mjs';
import { isObj } from '../types.ts';
import { ETH_ARB_CONTRACTS as ETH, type EthereumSyncOptions, ExplorerRateLimitError, sleep, TokenAmount } from './ethereum-sync.ts';
import { receipts, type Receipt } from './wallet-receipts.ts';
import { addressHash } from './store.ts';
import { emptyWalletRow, runWalletStream, verifyBoundary } from './wallet-page.ts';
import type { BridgeProof, OnchainTxRow, SyncCursorRecord } from './types.ts';

// https://github.com/apyx-labs · https://bscscan.com/token/0x9cd57d3685e6868cacaa8bdcaaf52cbdebf4fa25
export const BSC_TOKENS = {
  apxUSD: '0x6b3788fd6604bbf03c5378d24e57bb334baad4af',
  apyUSD: '0xa14556f13516c53ff035858ffd21e1625e7eadfd',
  sUSDat: '0x9cd57d3685e6868cacaa8bdcaaf52cbdebf4fa25',
};
const ETH_TOKENS = { apxUSD: ETH.apxUsd, apyUSD: ETH.apyUsd, sUSDat: ETH.susdat };
const CORE = Object.keys(BSC_TOKENS) as BridgeProof['token'][];
const STABLE = new Set(['0x55d398326f99059ff775485246999027b3197955', '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d']);
const TRANSFER = eventTopic('Transfer(address,address,uint256)');
const HASH = /^0x[0-9a-f]{64}$/;
const ETH_SELECTOR = '5009297550715157269', BSC_SELECTOR = '11344663589394136015';

async function json(opts: EthereumSyncOptions, url: URL) {
  const done = new AbortController();
  const signal = anySignal([done.signal, opts.signal], 10_000);
  try {
    const res = await opts.fetcher(url.toString(), { redirect: 'manual', cache: 'no-store', signal });
    if (!res.ok || res.redirected) {
      void res.body?.cancel().catch(() => {});
      if (res.status === 429) throw new ExplorerRateLimitError();
      throw new Error('跨链索引不可用');
    }
    const body = await readJsonResponse(res, { maxBytes: 8 * 1024 * 1024, signal });
    if (!isObj(body) || body.error) throw new Error('跨链索引格式有误');
    return body;
  } finally { done.abort(); }
}

// https://docs.chain.link/ccip/tools/api/get-messages
// 查询只提供候选关系。两端的真实转账金额、先后顺序和唯一性还须由本地账本核对。
async function messages(opts: EthereumSyncOptions) {
  const matches = new Map<string, BridgeProof>();
  const seen = new Set<string>();
  let cursor = '';
  const wallet = opts.address.toLowerCase();
  for (let i = 0; i < 8; i++) {
    const url = new URL('https://api.ccip.chain.link/v2/messages');
    url.searchParams.set('limit', '200');
    if (cursor) url.searchParams.set('cursor', cursor);
    else url.searchParams.set('sender', wallet);
    const result = await json(opts, url);
    if (!Array.isArray(result.data) || !isObj(result.pagination)) throw new Error('CCIP 缺少分页');
    for (const m of result.data) {
      if (!isObj(m) || m.status !== 'SUCCESS' || String(m.sender).toLowerCase() !== wallet
        || String(m.tokenReceiver ?? m.receiver).toLowerCase() !== wallet
        || !isObj(m.sourceNetworkInfo) || !isObj(m.destNetworkInfo) || !isObj(m.sourceTokenAmount)) continue;
      const a = m.sourceNetworkInfo.chainSelector, b = m.destNetworkInfo.chainSelector;
      const toBsc = a === ETH_SELECTOR && b === BSC_SELECTOR;
      if (!toBsc && !(a === BSC_SELECTOR && b === ETH_SELECTOR)) continue;
      const source = String(m.sourceTokenAmount.tokenAddress).toLowerCase();
      const token = CORE.find(k => (toBsc ? ETH_TOKENS : BSC_TOKENS)[k] === source);
      if (!token) continue;
      const raw = m.sourceTokenAmount.tokenAmount;
      const messageId = String(m.messageId).toLowerCase();
      const ethHash = String(toBsc ? m.sendTransactionHash : m.receiptTransactionHash).toLowerCase();
      const bscHash = String(toBsc ? m.receiptTransactionHash : m.sendTransactionHash).toLowerCase();
      if (![messageId, ethHash, bscHash].every(h => HASH.test(h) && !seen.has(h))
        || typeof raw !== 'string' || !/^[1-9]\d{0,77}$/.test(raw)) throw new Error('CCIP 身份或金额冲突');
      for (const h of [messageId, ethHash, bscHash]) seen.add(h);
      matches.set(bscHash, { messageId, ethHash, toBsc, token, raw });
    }
    if (result.pagination.hasNextPage === false) return matches;
    const next = result.pagination.cursor;
    if (typeof next !== 'string' || !next || next === cursor || next.length > 4096) throw new Error('CCIP 翻页未推进');
    cursor = next;
  }
  throw new Error('CCIP 未读完');
}

// 只用 BNB Chain 索引定位交易。绝不以浮点 value、代币名称或时间接近证明成本。
// https://github.com/EverexIO/Ethplorer/wiki/Ethplorer-API#get-address-history
async function bscIndex(opts: EthereumSyncOptions, prev: SyncCursorRecord, endMs: number) {
  const saved = opts.store.historyResume(prev.streamKey);
  const until = saved?.untilMs ?? endMs;
  const since = saved?.fromMs ?? Math.max(0, prev.cursorMs - 600_000);
  const times = new Map<string, number>();
  for (const key of saved?.boundaryKeys ?? []) times.set(key.slice(0, 66), Number(key.slice(67)));
  let frontier = saved?.frontier ?? Math.floor(until / 1000) + 1;
  let boundary: string[] = saved?.page ? JSON.parse(saved.page) : [];
  const persist = () => opts.store.saveHistoryResume(prev.streamKey, {
    fromMs: since, untilMs: until, frontier, page: JSON.stringify(boundary), boundaryKeys: [...times].map(([h, t]) => h + ':' + t),
  });
  for (let i = 0; frontier && i < 6; i++) {
    await sleep(opts.spacingMs ?? 650, opts.signal);
    const url = new URL('https://api.binplorer.com/getAddressHistory/' + opts.address);
    url.search = new URLSearchParams({ apiKey: 'freekey', limit: '100', timestamp: String(frontier) }).toString();
    const { operations } = await json(opts, url);
    if (!Array.isArray(operations) || operations.length > 100) throw new Error('BSC 格式不符');
    const key = (op: typeof operations[number]) => addressHash(JSON.stringify([
      op.transactionHash, op.timestamp, op.tokenInfo?.address, op.from, op.to, op.rawValue ?? op.value,
    ]));
    verifyBoundary(boundary, operations.map(key));
    let oldest = frontier;
    for (const op of operations) {
      const time = Number(op?.timestamp);
      if (!Number.isSafeInteger(time) || time <= 0 || time > oldest || !isObj(op?.tokenInfo)) throw new Error('BSC 顺序异常');
      oldest = time;
      if (time * 1000 > until || time * 1000 < since || !Object.values(BSC_TOKENS).includes(String(op.tokenInfo.address).toLowerCase())) continue;
      const hash = String(op.transactionHash).toLowerCase();
      if (!HASH.test(hash) || (times.has(hash) && times.get(hash) !== time * 1000)) throw new Error('BSC 交易编号冲突');
      times.set(hash, time * 1000);
    }
    if (operations.length === 100 && oldest + 1 >= frontier) throw new Error('BSC 单秒满页');
    boundary = operations.filter(op => Number(op.timestamp) === oldest).map(key);
    frontier = operations.length < 100 || oldest * 1000 < since ? 0 : oldest + 1;
    persist();
  }
  return { times, until, since, pending: frontier > 0 };
}

export function bscRow(opts: EthereumSyncOptions, hash: string, tsMs: number, proof: Receipt) {
  const owner = '0x' + opts.address.toLowerCase().slice(2).padStart(64, '0');
  const amounts = { apxUSD: 0n, apyUSD: 0n, sUSDat: 0n, stable: 0n };
  let other = false, stableFlow = false;
  for (const { address, topics, data } of proof.logs) {
    if (topics[0] !== TRANSFER || topics[1] === topics[2] || topics[1] !== owner && topics[2] !== owner) continue;
    const token = STABLE.has(address) ? 'stable' : CORE.find(k => BSC_TOKENS[k] === address);
    if (!token) { other = true; continue; }
    if (data.length !== 66 || topics.length !== 3) throw new Error('BSC 代币日志不符');
    if (token === 'stable' && BigInt(data)) stableFlow = true;
    amounts[token] += BigInt(data) * (topics[1] === owner ? -1n : 1n);
  }
  const exact = (n: bigint) => new TokenAmount(n.toString()).div('1e18').toFixed();
  const bridgeAmounts = { apx: exact(amounts.apxUSD), apy: exact(amounts.apyUSD), susdat: exact(amounts.sUSDat), stable: exact(amounts.stable) };
  const deltas = Object.values(amounts).filter(n => n !== 0n);
  const swap = !other && deltas.length === 2 && deltas[0]! * deltas[1]! < 0n;
  const row = emptyWalletRow(opts, hash, proof.block, tsMs);
  row.chain = 'bsc';
  row.txIndex = proof.txIndex;
  row.protocol = swap ? 'bsc_swap' : 'transfer';
  row.action = swap ? 'swap' : other || stableFlow ? 'ambiguous' : 'transfer';
  row.usdcDelta = Number(bridgeAmounts.stable);
  row.apxDelta = Number(bridgeAmounts.apx);
  row.apyDelta = Number(bridgeAmounts.apy);
  row.otherTokenFlowsJson = JSON.stringify({ sUSDat: Number(bridgeAmounts.susdat), bridgeAmounts });
  return row;
}

export async function syncBridgeHistory(opts: EthereumSyncOptions, endMs: number) {
  await runWalletStream(opts, 'bsc:wallet', endMs, async prev => {
    const { times, until, since, pending } = await bscIndex(opts, prev, endMs);
    if (pending) return null;
    const links = await messages(opts);
    const rows = new Map<string, OnchainTxRow>();
    for (const r of opts.store.walletEvents(prev.streamKey)) {
      if (r.tsMs >= since && times.get(r.txHash) !== r.tsMs) {
        opts.store.saveHistoryResume(prev.streamKey, null);
        throw new Error('BSC 增量缺少旧交易');
      }
      // 同一批固定的索引按哈希续读，避免密集成交反复卡在最后 50 块。
      if (r.tsMs < since || prev.truncated && !prev.cursorMs || r.blockNumber < prev.cursorBlock - 50) rows.set(r.txHash, r);
    }
    const missing = [...times].filter(([h]) => !rows.has(h)).sort((a, b) => a[1] - b[1]);
    const batch = missing.slice(0, 80);
    const verified = await receipts(opts, 'bsc', batch.map(([h]) => h));
    for (const [hash, tsMs] of batch) rows.set(hash, bscRow(opts, hash, tsMs, verified.get(hash)!));
    let last = 0, firstMs = 0;
    for (const row of rows.values()) {
      last = Math.max(last, row.blockNumber);
      firstMs = Math.min(firstMs || Infinity, row.tsMs);
      row.bridge = links.get(row.txHash);
      if (row.bridge && row.protocol === 'bsc_swap') { row.protocol = 'transfer'; row.action = 'ambiguous'; }
    }
    return { from: 0, last, firstMs, rows: [...rows.values()], more: missing.length > batch.length, endMs: until };
  });
}
