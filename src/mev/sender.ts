// 交易的发送与结清（docs/mev.md 第 1.4 节）。规则：
// - 交易先入库再发送；发送结果不明或被节点拒绝都记为 unknown，不换 nonce 重发，等链上给结论。
// - 每轮先读完整的回执、热钱包 nonce 和规范区块，再一次性落账。
//   没有回执不等于没上链：nonce 没被占用且节点区块已越过 deadlineBlock 加宽限，才记为 expired
//   （此后上链只会因过期回滚）；只有最终规范区块中另一笔同账户、同 nonce 的交易才能证明外部占号。
import { AbiReader, isAddress, lower, quantity, toQuantity } from './codec.ts';
import { RpcError, unwrap, type RpcCall, type RpcClient } from './rpc.ts';
import { EXECUTED_TOPIC } from './simulate.ts';
import { utcDayStart } from './risk.ts';
import type { MevStore, ReceiptStatus, StoredTx, TxStatus } from './store.ts';

/** 过了 deadlineBlock 之后再等多少个区块才认定过期（Base 约 2 秒一块）。 */
export const EXPIRE_GRACE_BLOCKS = 15;
/** 最终 nonce 已前进而回执持续缺失时，转到低频原号及区块核对。 */
export const MISSING_LIMIT = 5;
export const RECEIPT_RECHECK_MS = 60_000;
/** 一次实盘期间，同一个 nonce 上过期未上链的交易到这个数就停实盘。 */
export const MAX_OPEN_PER_NONCE = 3;
const MISSING_FEE = '回执缺少 L1 数据费，保留费用预留并继续核对';
const WAITING_FINALITY = '已收到规范链回执，等待区块最终确认';
const WAITING_RECEIPT = '最终 nonce 已前进，保留费用并按原交易哈希核对回执';
const RECEIPT_BATCH_SIZE = 20;

async function readBatches(rpc: RpcClient, calls: RpcCall[], timeoutMs?: number | (() => number)): Promise<unknown[]> {
  const results: unknown[] = [];
  for (let start = 0; start < calls.length; start += RECEIPT_BATCH_SIZE) {
    const timeout = typeof timeoutMs === 'function' ? timeoutMs() : timeoutMs;
    results.push(...unwrap(await rpc.batch(calls.slice(start, start + RECEIPT_BATCH_SIZE), timeout)));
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
  const height = Number(quantity(row.number)), at = Number(quantity(row.timestamp)) * 1000;
  if (!Number.isSafeInteger(height) || !Number.isSafeInteger(at)) throw new TypeError('节点区块高度或时间无效');
  return { height, hash: blockHash(row.hash), at };
}

/** 在最终链上定位第一个交易计数超过目标 nonce 的区块，再核对块内实际交易。历史状态不可读时保留在途。 */
async function finalizedOccupant(rpc: RpcClient, operator: string, group: StoredTx[], final: ReturnType<typeof blockOf>, timeoutMs = 4_000) {
  const nonce = BigInt(group[0]!.nonce);
  const until = performance.now() + timeoutMs;
  const remaining = () => {
    const left = Math.ceil(until - performance.now());
    if (left <= 0) throw new Error('核对占号交易超时');
    return left;
  };
  const read = (method: string, params: unknown[]) => rpc.request(method, params, remaining());
  const originals = await readBatches(rpc, group.map(tx => ({ method: 'eth_getTransactionByHash', params: [tx.hash] })), remaining);
  for (const [i, raw] of originals.entries()) {
    if (raw === null) continue;
    const tx = raw as Record<string, unknown>;
    if (blockHash(tx.hash) !== group[i]!.hash || !isAddress(tx.from) || lower(tx.from) !== operator || quantity(tx.nonce) !== nonce) throw new TypeError('原交易身份不符');
    if (tx.blockNumber === null && tx.blockHash === null) continue;
    const height = quantity(tx.blockNumber), hash = blockHash(tx.blockHash);
    if (height > BigInt(final.height)) continue;
    const block = height === BigInt(final.height) ? final : blockOf(await read('eth_getBlockByNumber', [toQuantity(height), false]));
    if (BigInt(block.height) !== height) throw new TypeError('核对原交易时区块高度不符');
    if (block.hash === hash) return null; // 节点仍把原号列入最终链，等它自己的回执。
  }
  let low = 0, high = final.height;
  const countAt = async (height: number) => quantity(await read('eth_getTransactionCount', [operator, toQuantity(height)]));
  // 先探发送附近的高度，让常见情形只需读取近期状态。这个提示本身不能排除更早或过期后才上链的交易。
  const deadline = group[0]!.deadlineBlock;
  for (const hint of [Math.max(0, deadline - EXPIRE_GRACE_BLOCKS), deadline]) {
    if (hint < low || hint >= high) continue;
    if (await countAt(hint) <= nonce) low = hint + 1;
    else high = hint;
  }
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (await countAt(mid) <= nonce) low = mid + 1;
    else high = mid;
  }
  const tag = toQuantity(high);
  const raw = await read('eth_getBlockByNumber', [tag, true]) as Record<string, unknown> | null;
  const block = blockOf(raw);
  const header = await read('eth_getBlockByNumber', [tag, false]) as Record<string, unknown> | null;
  const canonical = blockOf(header);
  const anchor = high === final.height ? canonical : blockOf(await read('eth_getBlockByNumber', [toQuantity(final.height), false]));
  if (anchor.height !== final.height || anchor.hash !== final.hash || block.height !== high || canonical.height !== high || block.hash !== canonical.hash ||
      !Array.isArray(raw?.transactions) || !Array.isArray(header?.transactions) || raw.transactions.length !== header.transactions.length) throw new TypeError('占号交易的规范区块不一致');
  let hash: string | null = null;
  for (const [i, tx] of raw.transactions.entries()) {
    if (!isAddress(tx?.from) || blockHash(tx.hash) !== blockHash(header.transactions[i])) throw new TypeError('区块交易身份不一致');
    if (lower(tx.from) !== operator || quantity(tx.nonce) !== nonce) continue;
    if (hash !== null || quantity(tx.blockNumber) !== BigInt(high) || blockHash(tx.blockHash) !== block.hash) throw new TypeError('同 nonce 的区块交易身份不符');
    hash = blockHash(tx.hash);
  }
  return hash ? { hash, block } : null;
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

/** 读账户与本轮到期的原号。除低频重试时间外，所有账务变更在核对之后一起提交。 */
export async function settleOpen(rpc: RpcClient, store: MevStore, operator: string, now: number, timeoutMs?: number): Promise<SettleResult> {
  const pending = store.openTxs();
  const legacy = store.legacyGroups();
  const open = [...pending, ...legacy];
  const slow = pending.filter(tx => tx.missingChecks >= MISSING_LIMIT - 1);
  const due = slow.filter(tx => tx.nextReceiptCheckAt <= now || tx.nextReceiptCheckAt > now + RECEIPT_RECHECK_MS)
    .sort((a, b) => a.nextReceiptCheckAt - b.nextReceiptCheckAt)[0];
  const deferred = new Set(slow.filter(tx => tx.nonce !== due?.nonce).map(tx => tx.hash));
  const checking = open.filter(tx => !deferred.has(tx.hash));
  const scheduled = new Set<string>();
  const waitForReceipt = (tx: StoredTx) => {
    if (scheduled.has(tx.hash)) return;
    const checks = Math.min(MISSING_LIMIT, tx.missingChecks + 1);
    store.waitForReceipt(tx.hash, checks, checks >= MISSING_LIMIT ? now + RECEIPT_RECHECK_MS : 0, WAITING_RECEIPT);
    scheduled.add(tx.hash);
  };
  const retrying = pending.filter(tx => tx.missingChecks > 0 && !deferred.has(tx.hash));
  if (retrying.length) store.transaction(() => {
    // 已见最终 nonce 前进的原号在发起查询前登记重试，后续 RPC 错误或进程中断也会进入低频核对。
    for (const tx of retrying) waitForReceipt(tx);
  });
  const results = await readBatches(rpc, [
    { method: 'eth_blockNumber', params: [] },
    { method: 'eth_getTransactionCount', params: [operator, 'latest'] },
    { method: 'eth_getBalance', params: [operator, 'latest'] },
    ...(checking.length ? [{ method: 'eth_getBlockByNumber', params: ['finalized', false] }] : []),
    ...checking.map(tx => ({ method: 'eth_getTransactionReceipt', params: [tx.hash] })),
  ], timeoutMs);
  const account: ChainAccount = { head: Number(quantity(results[0])), nonce: Number(quantity(results[1])), balance: quantity(results[2]) };
  if (!Number.isSafeInteger(account.head) || !Number.isSafeInteger(account.nonce)) throw new TypeError('节点的区块高度或账户 nonce 无效');
  // 先把全部回执解析完再动库：任何一份无效都整轮不结清。
  const receipts = new Map(checking.map((tx, index) => [tx.hash, parseReceipt(results[4 + index], tx.hash, operator)]));
  const settled: Settled[] = [];
  let fault: string | null = null;
  if (!checking.length) return { account, settled, fault, checkedLegacy: false };
  const heights = new Set<number>();
  checking.forEach(tx => {
    if (tx.block !== null) heights.add(tx.block);
    const receipt = receipts.get(tx.hash);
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
  if (!Number.isSafeInteger(finalNonce) || finalNonce > account.nonce) throw new TypeError('节点的最终 nonce 与最新账户不一致');
  const canonical = new Map<number, ReturnType<typeof blockOf>>();
  blockHeights.forEach((height, i) => {
    if (blocks[i] === null) return;
    const block = blockOf(blocks[i]);
    if (block.height !== height || (height === final.height && block.hash !== final.hash)) throw new TypeError('节点返回的规范区块不一致');
    canonical.set(height, block);
  });
  const verifiedNonces = new Set<number>();
  const unchangedLegacy = new Map<number, { hash: string; blockHash: string; at: number }>();
  checking.forEach(tx => {
    const r = receipts.get(tx.hash), block = r ? canonical.get(r.block) : undefined;
    if (!r || !block || block.hash !== r.blockHash || r.feeWei === null || r.block > final.height || tx.nonce >= finalNonce) return;
    if (verifiedNonces.has(tx.nonce)) throw new TypeError('同一 nonce 的规范回执互相冲突');
    verifiedNonces.add(tx.nonce);
    if (tx.status === r.status && tx.feeWei === r.feeWei && tx.profit === r.profit &&
        tx.block === r.block && tx.settledAt !== null && utcDayStart(tx.settledAt) === utcDayStart(block.at)) {
      unchangedLegacy.set(tx.nonce, { hash: tx.hash, blockHash: r.blockHash, at: block.at });
    }
  });
  let occupant: Awaited<ReturnType<typeof finalizedOccupant>> = null;
  if (due && due.nonce < finalNonce && !store.hasMinedNonce(due.nonce)) {
    const group = open.filter(tx => tx.nonce === due.nonce);
    const allMissing = group.every(tx => {
      if (receipts.get(tx.hash) !== null) return false;
      if (tx.block === null || tx.blockHash === null) return true;
      const previous = canonical.get(tx.block);
      return previous !== undefined && previous.hash !== tx.blockHash;
    });
    if (allMissing) {
      try { occupant = await finalizedOccupant(rpc, operator, group, final, timeoutMs); }
      catch { /* 缺项、错号、超时或节点不提供历史状态：继续按原号核对。 */ }
    }
  }
  store.transaction(() => {
    const external = occupant && !store.resumeKnownOccupant(occupant.hash, due!.nonce) ? occupant : null;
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
    checking.forEach(tx => {
      if (visible.has(tx.hash)) return;
      const receipt = receipts.get(tx.hash);
      const block = receipt ? canonical.get(receipt.block) : undefined;
      if (!receipt || !block || block.hash !== receipt.blockHash) {
        if (tx.block === null || !tx.blockHash) return;
        const previous = canonical.get(tx.block);
        if (previous && previous.hash !== tx.blockHash) { store.forgetReceipt(tx.hash); scheduled.delete(tx.hash); }
        else {
          visible.add(tx.hash); waitingNonces.add(tx.nonce);
          if (!receipt && tx.nonce < finalNonce) waitForReceipt(tx);
        }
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
      if (deferred.has(tx.hash)) return;
      if (external && due?.nonce === tx.nonce) {
        store.settleTx(tx.hash, 'lost', now, { block: external.block.height, blockHash: external.block.hash, error: `最终区块中的交易 ${external.hash} 占用了该 nonce` });
        settled.push({ tx, status: 'lost' });
        fault = `热钱包的 nonce ${tx.nonce} 被不属于本模块的交易占用（${external.hash}），请核对后再开始实盘`;
        return;
      }
      if (tx.nonce < finalNonce || tx.missingChecks > 0) {
        waitForReceipt(tx);
        return;
      }
      if (tx.nonce < account.nonce) return;
      if (tx.status !== 'expired' && account.head > tx.deadlineBlock + EXPIRE_GRACE_BLOCKS) { store.setTxStatus(tx.hash, 'expired', tx.error); settled.push({ tx, status: 'expired' }); }
    });
    if (fault) store.writeState('fault', fault, now);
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
