// 交易的发送与结清（docs/mev.md 第 1.4 节）。规则：
// - 交易先入库再发送；发送结果不明或被节点拒绝都记为 unknown，不换 nonce 重发，等链上给结论。
// - 每轮先读完整的回执、热钱包 nonce 和规范区块，再一次性落账。
//   没有回执不等于没上链：nonce 没被占用且节点区块已越过 deadlineBlock 加宽限，才记为 expired
//   （此后上链只会因过期回滚）；nonce 已被占用却连续多次查不到本模块任何一笔的回执，才记为 lost 并报故障。
import { AbiReader, isAddress, lower, quantity, toQuantity } from './codec.ts';
import { RpcError, unwrap, type RpcCall, type RpcClient } from './rpc.ts';
import { EXECUTED_TOPIC } from './simulate.ts';
import { utcDayStart } from './risk.ts';
import type { MevStore, ReceiptStatus, StoredTx, TxStatus } from './store.ts';

/** 过了 deadlineBlock 之后再等多少个区块才认定过期（Base 约 2 秒一块）。 */
export const EXPIRE_GRACE_BLOCKS = 15;
/** nonce 已被占用但没有回执时，连续查多少轮才认定不是本模块的交易。 */
export const MISSING_LIMIT = 5;
/** 一次实盘期间，同一个 nonce 上过期未上链的交易到这个数就停实盘。 */
export const MAX_OPEN_PER_NONCE = 3;
const MISSING_FEE = '回执缺少 L1 数据费，保留费用预留并继续核对';
const WAITING_FINALITY = '已收到规范链回执，等待区块最终确认';
const RECEIPT_BATCH_SIZE = 20;

async function readBatches(rpc: RpcClient, calls: RpcCall[], timeoutMs?: number): Promise<unknown[]> {
  const results: unknown[] = [];
  for (let start = 0; start < calls.length; start += RECEIPT_BATCH_SIZE) {
    results.push(...unwrap(await rpc.batch(calls.slice(start, start + RECEIPT_BATCH_SIZE), timeoutMs)));
  }
  return results;
}

export interface ChainAccount { head: number; nonce: number; balance: bigint }
export interface Settled { tx: StoredTx; status: TxStatus }
export interface SettleResult { account: ChainAccount; settled: Settled[]; fault: string | null; checkedLegacy: boolean }

interface Receipt { status: ReceiptStatus; block: number; blockHash: string; feeWei: bigint | null; profit: bigint | null }

function blockHash(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[\da-f]{64}$/i.test(value)) throw new TypeError('区块哈希无效');
  return lower(value);
}
function blockOf(raw: unknown) {
  if (!raw || typeof raw !== 'object') throw new TypeError('节点缺少核对回执的区块');
  const row = raw as Record<string, unknown>;
  return { height: Number(quantity(row.number)), hash: blockHash(row.hash), at: Number(quantity(row.timestamp)) * 1000 };
}

function parseReceipt(raw: unknown, hash: string, operator: string): Receipt | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object') throw new TypeError('回执格式无效');
  const receipt = raw as Record<string, unknown>;
  if (typeof receipt.transactionHash !== 'string' || lower(receipt.transactionHash) !== hash) throw new TypeError('回执的交易哈希对不上');
  if (!isAddress(receipt.from) || lower(receipt.from) !== operator || !isAddress(receipt.to)) throw new TypeError('回执的发送账户或执行合约无效');
  const executor = lower(receipt.to);
  if (receipt.status !== '0x1' && receipt.status !== '0x0') throw new TypeError('回执没有状态');
  const executionFee = quantity(receipt.gasUsed) * quantity(receipt.effectiveGasPrice);
  const feeWei = receipt.l1Fee == null ? null : executionFee + quantity(receipt.l1Fee);
  let profit: bigint | null = null;
  if (receipt.status === '0x1' && Array.isArray(receipt.logs)) for (const log of receipt.logs as Record<string, unknown>[]) {
    if (typeof log?.address !== 'string' || lower(log.address) !== executor || !Array.isArray(log.topics) || log.topics[0] !== EXECUTED_TOPIC || typeof log.data !== 'string') continue;
    profit = new AbiReader(log.data).uint(32);
  }
  return { status: receipt.status === '0x1' ? 'success' : 'reverted', block: Number(quantity(receipt.blockNumber)), blockHash: blockHash(receipt.blockHash), feeWei, profit };
}

/** 读一次账户与全部未结清交易的回执，并把能下结论的结清。传输失败或应答无效时抛出，库不变。 */
export async function settleOpen(rpc: RpcClient, store: MevStore, operator: string, now: number, timeoutMs?: number): Promise<SettleResult> {
  const pending = store.openTxs();
  const legacy = store.legacyGroups();
  const open = [...pending, ...legacy];
  const results = await readBatches(rpc, [
    { method: 'eth_blockNumber', params: [] },
    { method: 'eth_getTransactionCount', params: [operator, 'latest'] },
    { method: 'eth_getBalance', params: [operator, 'latest'] },
    ...(open.length ? [{ method: 'eth_getBlockByNumber', params: ['finalized', false] }] : []),
    ...open.map(tx => ({ method: 'eth_getTransactionReceipt', params: [tx.hash] })),
  ], timeoutMs);
  const account: ChainAccount = { head: Number(quantity(results[0])), nonce: Number(quantity(results[1])), balance: quantity(results[2]) };
  // 先把全部回执解析完再动库：任何一份无效都整轮不结清。
  const receipts = open.map((tx, index) => parseReceipt(results[4 + index], tx.hash, operator));
  const settled: Settled[] = [];
  let fault: string | null = null;
  if (!open.length) return { account, settled, fault, checkedLegacy: false };
  const heights = new Set<number>();
  open.forEach((tx, index) => {
    if (tx.block !== null) heights.add(tx.block);
    const receipt = receipts[index];
    if (receipt) heights.add(receipt.block);
  });
  const blockHeights = [...heights];
  const final = blockOf(results[3]);
  if (final.height > account.head) throw new TypeError('节点的最终区块高于最新区块');
  const [finalCount, ...blocks] = await readBatches(rpc, [
    { method: 'eth_getTransactionCount', params: [operator, toQuantity(final.height)] },
    ...blockHeights.map(height => ({ method: 'eth_getBlockByNumber', params: [toQuantity(height), false] })),
  ], timeoutMs);
  const finalNonce = Number(quantity(finalCount));
  const canonical = new Map<number, ReturnType<typeof blockOf>>();
  blockHeights.forEach((height, i) => {
    if (blocks[i] === null) return;
    const block = blockOf(blocks[i]);
    if (block.height !== height || (height === final.height && block.hash !== final.hash)) throw new TypeError('节点返回的规范区块不一致');
    canonical.set(height, block);
  });
  const verifiedNonces = new Set<number>();
  const unchangedLegacy = new Map<number, { hash: string; blockHash: string; at: number }>();
  open.forEach((tx, i) => {
    const r = receipts[i], block = r ? canonical.get(r.block) : undefined;
    if (!r || !block || block.hash !== r.blockHash || r.feeWei === null || r.block > final.height || tx.nonce >= finalNonce) return;
    if (verifiedNonces.has(tx.nonce)) throw new TypeError('同一 nonce 的规范回执互相冲突');
    verifiedNonces.add(tx.nonce);
    if (tx.status === r.status && tx.feeWei === r.feeWei && tx.profit === r.profit &&
        tx.block === r.block && tx.settledAt !== null && utcDayStart(tx.settledAt) === utcDayStart(block.at)) {
      unchangedLegacy.set(tx.nonce, { hash: tx.hash, blockHash: r.blockHash, at: block.at });
    }
  });
  store.transaction(() => {
    const minedNonces = new Set<number>();
    const waitingNonces = new Set<number>();
    const visible = new Set<string>();
    for (const tx of legacy) {
      const confirmed = unchangedLegacy.get(tx.nonce);
      if (!confirmed || confirmed.hash !== tx.hash && tx.status !== 'replaced') { store.reopenLegacy(tx); continue; }
      if (confirmed.hash === tx.hash) store.identifyLegacy(tx.hash, confirmed.blockHash, confirmed.at);
      visible.add(tx.hash); minedNonces.add(tx.nonce);
    }
    let firstUnresolved = Infinity;
    for (const { nonce } of open) if (!verifiedNonces.has(nonce) && !store.hasMinedNonce(nonce)) firstUnresolved = Math.min(firstUnresolved, nonce);
    open.forEach((tx, index) => {
      if (visible.has(tx.hash)) return;
      const receipt = receipts[index];
      const block = receipt ? canonical.get(receipt.block) : undefined;
      if (!receipt || !block || block.hash !== receipt.blockHash) {
        if (tx.block === null || !tx.blockHash) return;
        const previous = canonical.get(tx.block);
        if (previous && previous.hash !== tx.blockHash) store.forgetReceipt(tx.hash);
        else { visible.add(tx.hash); waitingNonces.add(tx.nonce); }
        return;
      }
      if (waitingNonces.has(tx.nonce) || minedNonces.has(tx.nonce)) throw new TypeError('同一 nonce 的规范回执互相冲突');
      visible.add(tx.hash);
      if (receipt.feeWei === null || receipt.block > final.height || finalNonce <= tx.nonce || tx.nonce > firstUnresolved) {
        store.observeReceipt(tx.hash, receipt.block, receipt.blockHash, receipt.status, receipt.feeWei, receipt.feeWei === null ? MISSING_FEE : WAITING_FINALITY);
        waitingNonces.add(tx.nonce);
        return;
      }
      store.settleTx(tx.hash, receipt.status, block.at, { block: receipt.block, blockHash: receipt.blockHash, feeWei: receipt.feeWei, profit: receipt.profit });
      settled.push({ tx, status: receipt.status });
      minedNonces.add(tx.nonce);
    });
    open.forEach(tx => {
      if (visible.has(tx.hash) || waitingNonces.has(tx.nonce)) return;
      if (minedNonces.has(tx.nonce) || store.hasMinedNonce(tx.nonce)) { store.settleTx(tx.hash, 'replaced', now); settled.push({ tx, status: 'replaced' }); return; }
      if (tx.nonce < account.nonce) {
        if (tx.nonce >= finalNonce) return;
        // nonce 已被占用，但这一笔没有回执：可能是回执索引滞后，也可能是别的交易占了这个 nonce。
        const checks = tx.missingChecks + 1;
        if (checks < MISSING_LIMIT) { store.setMissingChecks(tx.hash, checks); return; }
        store.settleTx(tx.hash, 'lost', now, { error: '该 nonce 已被占用，但查不到本模块这笔交易的回执' });
        settled.push({ tx, status: 'lost' });
        fault = `热钱包的 nonce ${tx.nonce} 被不属于本模块的交易占用（或节点丢了回执）。这把钥匙可能在别处被使用，请核对后再开始实盘`;
        return;
      }
      if (tx.missingChecks) store.setMissingChecks(tx.hash, 0);
      if (tx.status !== 'expired' && account.head > tx.deadlineBlock + EXPIRE_GRACE_BLOCKS) { store.setTxStatus(tx.hash, 'expired', tx.error); settled.push({ tx, status: 'expired' }); }
    });
  });
  return { account, settled, fault, checkedLegacy: legacy.length > 0 };
}

/** 发出一笔已入库的交易。返回节点是否接受；不接受或结果不明时状态记为 unknown，由 settleOpen 给结论。 */
export async function sendRecorded(rpc: RpcClient, store: MevStore, tx: { hash: string; raw: string }, timeoutMs?: number): Promise<{ accepted: boolean; error: string | null; rejected: boolean }> {
  try {
    const echoed = await rpc.request('eth_sendRawTransaction', [tx.raw], timeoutMs);
    if (typeof echoed !== 'string' || lower(echoed) !== tx.hash) throw new Error('节点回显的交易哈希不符，继续按原哈希核对');
    store.setTxStatus(tx.hash, 'sent');
    return { accepted: true, error: null, rejected: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : '未知错误';
    // 节点说已经有这笔交易：之前那次发送其实到了。
    if (error instanceof RpcError && /^(?:already known|known transaction|already imported)\b/i.test(message)) { store.setTxStatus(tx.hash, 'sent'); return { accepted: true, error: null, rejected: false }; }
    store.setTxStatus(tx.hash, 'unknown', message.slice(0, 200));
    return { accepted: false, error: message.slice(0, 200), rejected: error instanceof RpcError };
  }
}
