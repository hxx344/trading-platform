import { anySignal } from '../../../any-signal.mjs';
import { DEFAULT_ETH_RPC_URLS } from '../../../apyx/contracts.ts';
import { eventTopic } from '../../../mev/codec.ts';
import { readJsonResponse } from '../../../vendor/response.mjs';
import { isObj } from '../types.ts';
import { ETH_ARB_CONTRACTS as ETH, type EthereumSyncOptions, sleep } from './ethereum-sync.ts';
import { uint } from './morpho-interest.ts';
import type { OnchainTxRow } from './types.ts';

export type Receipt = {
  block: number; txIndex: number;
  logs: { address: string; topics: string[]; data: string }[];
};
const BSC_RPC = ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org'];

function receipt(raw: unknown, hash: string): Receipt {
  if (!isObj(raw) || String(raw.transactionHash).toLowerCase() !== hash || uint(raw.status) !== 1
    || !(uint(raw.blockNumber) > 0) || !(uint(raw.transactionIndex) >= 0) || !Array.isArray(raw.logs)
    || !/^0x[\da-f]{64}$/i.test(String(raw.blockHash))) throw new Error('回执与交易不符');
  const seen = new Set<number>();
  const logs = raw.logs.map((log: unknown) => {
    if (!isObj(log) || log.removed || log.blockHash !== raw.blockHash || log.transactionHash !== raw.transactionHash
      || uint(log.blockNumber) !== uint(raw.blockNumber) || uint(log.transactionIndex) !== uint(raw.transactionIndex)
      || !(uint(log.logIndex) >= 0) || seen.has(uint(log.logIndex)) || !/^0x[\da-f]{40}$/i.test(String(log.address))
      || !Array.isArray(log.topics) || !log.topics.every(t => /^0x[\da-f]{64}$/i.test(String(t)))
      || typeof log.data !== 'string' || !/^0x(?:[\da-f]{2})*$/i.test(log.data)) throw new Error('回执日志不完整');
    seen.add(uint(log.logIndex));
    return { address: String(log.address).toLowerCase(), topics: log.topics.map(t => String(t).toLowerCase()), data: log.data.toLowerCase() };
  });
  return { block: uint(raw.blockNumber), txIndex: uint(raw.transactionIndex), logs };
}

// 有界小批量。响应可能乱序，必须按 id 和原交易哈希分别核对。
export async function receipts(opts: EthereumSyncOptions, chain: 'ethereum' | 'bsc', hashes: string[]) {
  const out = new Map<string, Receipt>();
  for (let i = 0; i < hashes.length; i += 8) {
    const batch = hashes.slice(i, i + 8);
    const requests = batch.map((hash, id) => ({ jsonrpc: '2.0', id, method: 'eth_getTransactionReceipt', params: [hash] }));
    for (const rpc of chain === 'ethereum' ? DEFAULT_ETH_RPC_URLS.slice(0, 2) : BSC_RPC) {
      await sleep(opts.spacingMs ?? 300, opts.signal);
      const done = new AbortController();
      const signal = anySignal([done.signal, opts.signal], 8_000);
      try {
        const response = await opts.fetcher(rpc, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(requests),
          redirect: 'manual', signal,
        });
        if (!response.ok || response.redirected) { void response.body?.cancel().catch(() => {}); continue; }
        const json = await readJsonResponse(response, { maxBytes: 6 * 1024 * 1024, signal });
        if (!Array.isArray(json) || json.length !== batch.length) continue;
        const parsed = new Map<string, Receipt>();
        for (const item of json) {
          if (!isObj(item) || item.error || typeof item.id !== 'number') throw new Error();
          const hash = batch[item.id];
          if (!hash || parsed.has(hash)) throw new Error();
          parsed.set(hash, receipt(item.result, hash));
        }
        for (const [hash, value] of parsed) out.set(hash, value);
        break;
      } catch { opts.signal?.throwIfAborted(); }
      finally { done.abort(); }
    }
    if (!out.has(batch[0]!)) throw new Error(chain + ' 交易回执不完整，保留已核进度');
  }
  return out;
}

const change = eventTopic('ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32)');
const increase = eventTopic('IncreaseLiquidity(uint256,uint128,uint256,uint256)');
const decrease = eventTopic('DecreaseLiquidity(uint256,uint128,uint256,uint256)');
const collect = eventTopic('Collect(uint256,address,uint256,uint256)');
const v4Sender = '0x' + ETH.uniV4PosManager.slice(2).padStart(64, '0');

// V4 PositionManager 以 NFT 编号作为 salt。仅接受该管理器发出的变化，拒绝同交易多仓分摊。
export function resolvePosition(row: OnchainTxRow, proof: Receipt): void {
  const v4 = row.protocol === 'uniswap_v4';
  const manager = v4 ? ETH.uniV4PosManager : row.protocol === 'uniswap_v3' ? ETH.uniV3PosManager : ETH.pancakeV3PosManager;
  if (row.blockNumber !== proof.block || (row.txIndex != null && row.txIndex !== proof.txIndex)) throw new Error('LP 回执区块不符');
  row.txIndex = proof.txIndex;
  const ids = new Set<string>();
  let delta = 0n;
  for (const { address, topics, data } of proof.logs) {
    if (v4 && address === ETH.uniV4PoolManager && topics[0] === change && topics[2] === v4Sender) {
      if (topics.length !== 3 || data.length !== 258) throw new Error('V4 变动事件不完整');
      ids.add(BigInt('0x' + data.slice(194)).toString());
      delta += BigInt.asIntN(256, BigInt('0x' + data.slice(130, 194)));
    } else if (!v4 && address === manager && (topics[0] === increase || topics[0] === decrease || topics[0] === collect)) {
      if (topics.length !== 2 || data.length !== 194) throw new Error('V3 变动事件不完整');
      ids.add(BigInt(topics[1]!).toString());
      if (topics[0] !== collect) delta += BigInt('0x' + data.slice(2, 66)) * (topics[0] === increase ? 1n : -1n);
    }
  }
  if (!ids.size) {
    if (row.action !== 'swap' && !row.lpPositionKey) row.action = 'lp_ambiguous';
    return;
  }
  const key = manager + ':' + [...ids][0];
  if (ids.size > 1 || (row.lpPositionKey && row.lpPositionKey !== key)) {
    row.action = 'lp_ambiguous';
    row.lpPositionKey = null;
    return;
  }
  row.lpPositionKey = key;
  row.lpVerified = true;
  row.lpLiquidityDelta = delta.toString();
  if (row.action === 'swap') row.action = 'lp_ambiguous';
}
