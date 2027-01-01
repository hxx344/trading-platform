// 以太坊主网交易发送（多 Builder 私有 Bundle / 私有交易 / 公开 RPC）与规范链最终结清（docs/mev.md，L213/L220）。
// 核心规则：
// - 先入库再发送；私有模式全部 Builder 失败严禁滑落公开内存池；
// - 纯以太坊 L1 费用：executionFee = gasUsed * effectiveGasPrice（无 OP Stack l1Fee）；
// - 私有 Bundle 未被打包进目标块后经短宽限（2 块）即判 expired 不长占 nonce，但一旦出现任一未知结果仍保留 L213 链上对账。
import { AbiReader, isAddress, lower, quantity, toQuantity, type Hex } from './codec.ts';
import { parseFinalityBlockHeader, resolveFinalizedAncestor, type FinalityBlockHeader } from '../chain-finality.ts';
import {
  submitEthBundle,
  submitEthPrivateTx,
  type BuilderEndpointResult,
  type EthSubmitMode,
} from '../eth/builder-client.ts';
import type { EthFetchImpl } from '../eth/http-pool.ts';
import { HISTORY_RUNTIME, HISTORY_STORAGE } from './chain.ts';
import { RpcError, unwrap, type RpcCall, type RpcClient } from './rpc.ts';
import { EXECUTED_TOPIC } from './simulate.ts';
import { utcDayStart } from './risk.ts';
import type { MevStore, ProofPurpose, ReceiptStatus, StoredTx, TxStatus } from './store.ts';

/** 公开内存池交易在 deadlineBlock 之后的过期宽限（主网 5 块 ≈ 60 秒）。 */
export const EXPIRE_GRACE_BLOCKS = 5;
/** 私有 Bundle 过期宽限（主网 2 块 ≈ 24 秒，目标块已过且链上无回执即可安全释放 nonce）。 */
export const EXPIRE_GRACE_BLOCKS_BUNDLE = 2;
export const MISSING_LIMIT = 5;
export const RECEIPT_RECHECK_MS = 60_000;
/** 一次实盘会话期间，同一个 nonce 上连续过期未上链达到此数则停实盘（私有 Bundle 竞拍失败不计入此熔断，只统计公开池或异常卡单）。 */
export const MAX_OPEN_PER_NONCE = 3;

const WAITING_FINALITY = '已收到规范链回执，等待区块最终确认';
const WAITING_ANCESTOR = '正在核实回执区块与最终区块的祖先关系，保留费用预留';
const WAITING_RECEIPT = '最终 nonce 已前进，保留费用并按原交易哈希核对回执';
const RECEIPT_BATCH_SIZE = 20;
const DEFERRED_PROBE_BATCH = 4;
const RECENT_STATE_WINDOW = 120;
// 回执和占号线索是两个独立的轮询。节点不支持按哈希查交易时，线索查询仍不能跳过下一组回执。
const deferredProbeOffsets = new WeakMap<MevStore, Map<number, { receipt: number; occupant: number }>>();

function takeDeferredBatch(store: MevStore, purpose: 'receipt' | 'occupant', nonce: number, list: readonly StoredTx[], limit: number): StoredTx[] {
  if (!list.length || limit <= 0) return [];
  let byNonce = deferredProbeOffsets.get(store);
  if (!byNonce) { byNonce = new Map(); deferredProbeOffsets.set(store, byNonce); }
  const offsets = byNonce.get(nonce) ?? { receipt: 0, occupant: DEFERRED_PROBE_BATCH };
  const start = offsets[purpose] % list.length;
  const count = Math.min(limit, list.length);
  const picked: StoredTx[] = [];
  for (let i = 0; i < count; i++) picked.push(list[(start + i) % list.length]!);
  offsets[purpose] = (start + count) % list.length;
  byNonce.set(nonce, offsets);
  return picked;
}

const isHistoricalStateMissing = (error: unknown): boolean => error instanceof RpcError && (
  /missing trie node|trie node|state.*(?:not available|unavailable|pruned|discarded|not found)|could not find state|world state unavailable|header not found|block not found|distance to target block exceeds|historical state|archive|old data not available|pruned/i.test(error.message)
  || error.code === -32002
);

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

interface Receipt { status: ReceiptStatus; block: number; blockHash: string; feeWei: bigint; profit: bigint | null; bribeWei: bigint | null }
interface ProofTarget { hash: string; purpose: ProofPurpose }

function blockHash(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[\da-f]{64}$/i.test(value)) throw new TypeError('区块哈希无效');
  return lower(value);
}
function blockOf(raw: unknown) {
  const header = parseFinalityBlockHeader(raw);
  if (!Number.isSafeInteger(header.timestamp * 1000)) throw new TypeError('节点区块时间无效');
  return header;
}

async function finalizedBlocks(
  rpc: RpcClient,
  store: MevStore,
  final: FinalityBlockHeader,
  headers: Map<number, FinalityBlockHeader>,
  targets: Map<number, ProofTarget>,
  now: number,
  timeoutMs = 4_000,
) {
  const proven = new Map<number, FinalityBlockHeader>();
  const connect = (head: FinalityBlockHeader) => {
    proven.set(head.number, head);
    let parent = headers.get(head.number - 1);
    while (parent && parent.hash === head.parentHash) {
      proven.set(parent.number, parent);
      head = parent;
      parent = headers.get(head.number - 1);
    }
  };
  connect(final);
  const pending = [...targets].filter(([n]) => n < final.number && !proven.has(n))
    .map(([height, target]) => ({ height, ...target, progress: store.proofProgress(target.hash, target.purpose, height) }))
    .sort((a, b) => (a.progress.at ?? 0) - (b.progress.at ?? 0) || b.height - a.height);
  const next = pending[0];
  if (!next) return proven;
  const until = performance.now() + timeoutMs;
  const remaining = () => {
    const left = Math.ceil(until - performance.now());
    if (left <= 0) throw new Error('核对最终祖先超时');
    return left;
  };
  const bounded: RpcClient = {
    async request(method, params) {
      if (method === 'eth_call') {
        const code = await rpc.request('eth_getCode', [HISTORY_STORAGE, params[1]], remaining());
        if (typeof code !== 'string' || lower(code) !== HISTORY_RUNTIME) throw new Error('此锚缺少 EIP-2935 历史区块合约');
      }
      return rpc.request(method, params, remaining());
    },
    batch: calls => rpc.batch(calls, remaining()),
  };
  try {
    const history = final.number - next.height > 16 ? HISTORY_STORAGE : undefined;
    connect(await resolveFinalizedAncestor(bounded, next.height, final, next.progress, history));
  } catch { /* RPC 缺项或与最终锚冲突时保留预留 */ }
  const at = Math.max(now, (pending[pending.length - 1]!.progress.at ?? 0) + 1);
  store.saveProofProgress(next.hash, next.purpose, { ...next.progress, at });
  return proven;
}

async function finalizedOccupant(
  rpc: RpcClient,
  operator: string,
  group: StoredTx[],
  final: ReturnType<typeof blockOf>,
  timeoutMs = 4_000,
  extraProbeGroup: readonly StoredTx[] = [],
) {
  const nonce = BigInt(group[0]!.nonce);
  const until = performance.now() + timeoutMs;
  const remaining = () => {
    const left = Math.ceil(until - performance.now());
    if (left <= 0) throw new Error('核对占号交易超时');
    return left;
  };
  const read = (method: string, params: unknown[]) => rpc.request(method, params, remaining());

  async function readOccupantInBlock(height: number) {
    const tag = toQuantity(height);
    const raw = await read('eth_getBlockByNumber', [tag, true]) as Record<string, unknown> | null;
    const block = blockOf(raw);
    const header = await read('eth_getBlockByNumber', [tag, false]) as Record<string, unknown> | null;
    const canonical = blockOf(header);
    if (block.number !== height || canonical.number !== height || block.hash !== canonical.hash ||
        !Array.isArray(raw?.transactions) || !Array.isArray(header?.transactions) || raw.transactions.length !== header.transactions.length) {
      throw new TypeError('占号交易的规范区块不一致');
    }
    let hash: string | null = null;
    for (const [i, tx] of raw.transactions.entries()) {
      if (!isAddress(tx?.from) || blockHash(tx.hash) !== blockHash(header.transactions[i])) throw new TypeError('区块交易身份不一致');
      if (lower(tx.from) !== operator || quantity(tx.nonce) !== nonce) continue;
      if (hash !== null || quantity(tx.blockNumber) !== BigInt(height) || blockHash(tx.blockHash) !== block.hash) throw new TypeError('同 nonce 的区块交易身份不符');
      hash = blockHash(tx.hash);
    }
    return hash ? { hash, block: canonical } : null;
  }

  // 合并本轮轮转的 deferredExpired 历史哈希与最近 4 条记录做线索探测，保持有界且不饿死早期哈希
  const seenProbe = new Set<string>();
  const probeGroup: StoredTx[] = [];
  for (const tx of [...extraProbeGroup, ...group.slice(-4)]) {
    if (seenProbe.has(tx.hash)) continue;
    seenProbe.add(tx.hash);
    probeGroup.push(tx);
  }
  const originals = await readBatches(rpc, probeGroup.map(tx => ({ method: 'eth_getTransactionByHash', params: [tx.hash] })), remaining);
  let originalHeight: number | undefined;
  for (const [i, raw] of originals.entries()) {
    if (raw === null) continue;
    const tx = raw as Record<string, unknown>;
    if (blockHash(tx.hash) !== probeGroup[i]!.hash || !isAddress(tx.from) || lower(tx.from) !== operator || quantity(tx.nonce) !== nonce) throw new TypeError('原交易身份不符');
    if (tx.blockNumber === null && tx.blockHash === null) continue;
    const height = quantity(tx.blockNumber);
    blockHash(tx.blockHash);
    if (height <= BigInt(final.number)) {
      const candidateHeight = Number(height);
      originalHeight = candidateHeight;
      // 非归档节点按交易哈希直接查得规范区块即可 O(1) 定位占号交易，无需历史 state trie
      const direct = await readOccupantInBlock(candidateHeight);
      if (direct) return direct;
    }
  }

  const tryCountAt = async (height: number): Promise<bigint | null> => {
    try { return quantity(await read('eth_getTransactionCount', [operator, toQuantity(height)])); }
    catch (error) {
      if (isHistoricalStateMissing(error)) return null;
      throw error;
    }
  };

  let low = 0, high = final.number, lowFound = false, prunedFloor = -1;
  const probeHeight = async (height: number): Promise<'below' | 'above' | 'missing'> => {
    const count = await tryCountAt(height);
    if (count === null) { prunedFloor = Math.max(prunedFloor, height); return 'missing'; }
    if (count <= nonce) { low = Math.max(low, height + 1); lowFound = true; return 'below'; }
    high = Math.min(high, height);
    return 'above';
  };

  const newestDeadline = group[group.length - 1]!.deadlineBlock;
  const oldestDeadline = group[0]!.deadlineBlock;
  const recentFloor = Math.max(0, final.number - RECENT_STATE_WINDOW);

  // 优先尝试近期窗口内的线索（以最新行 deadlineBlock 为主），避免在非归档节点盲查过期旧高度或 low=0
  const recentHints = new Set<number>();
  for (const hint of [originalHeight, newestDeadline, Math.max(0, newestDeadline - EXPIRE_GRACE_BLOCKS)]) {
    if (hint !== undefined && hint >= recentFloor && hint < high) recentHints.add(hint);
  }
  for (const hint of recentHints) {
    if (hint < low || hint >= high || hint <= prunedFloor) continue;
    await probeHeight(hint);
  }

  // 若近期线索未确立下界，先探查 recentFloor（约 final.number - 120）把非归档 128 块窗口一次性框定
  if (!lowFound && high > recentFloor && recentFloor > prunedFloor) {
    const floorStatus = await probeHeight(recentFloor);
    if (floorStatus === 'above') {
      // 归档/深状态节点：占号早于近期窗口，可安全尝试更早的线索
      const olderHints = new Set<number>();
      for (const hint of [
        originalHeight, newestDeadline, Math.max(0, newestDeadline - EXPIRE_GRACE_BLOCKS),
        oldestDeadline, Math.max(0, oldestDeadline - EXPIRE_GRACE_BLOCKS),
      ]) {
        if (hint !== undefined && hint >= 0 && hint < high) olderHints.add(hint);
      }
      for (const hint of olderHints) {
        if (hint < low || hint >= high || hint <= prunedFloor) continue;
        await probeHeight(hint);
      }
    }
  }

  // 自 high 向下指数回退寻找下界；遇状态裁剪时折半逼近可读边界，绝不盲查 low=0
  let step = 1;
  while (!lowFound && high > prunedFloor + 1) {
    if (high === 0) { low = 0; lowFound = true; break; }
    const target = Math.max(prunedFloor + 1, high - step);
    if (target >= high) break;
    const status = await probeHeight(target);
    if (status === 'below') break;
    if (status === 'above') {
      if (target === 0) { low = 0; lowFound = true; break; }
      step = Math.min(high, step * 2);
    } else {
      if (step <= 1) break;
      step = Math.max(1, Math.floor(step / 2));
    }
  }

  if (!lowFound) {
    // 触达裁剪边界但 high 本身有 count(high) > nonce：核查 high 当块是否正好含占号交易，否则放弃等后续恢复
    return await readOccupantInBlock(high);
  }

  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    const count = await tryCountAt(mid);
    if (count === null) throw new Error('历史状态不可读，无法继续二分占号高度');
    if (count <= nonce) low = mid + 1;
    else high = mid;
  }
  return await readOccupantInBlock(high);
}

/** 解析以太坊 L1 回执（纯 gasUsed * effectiveGasPrice，不再要求 OP Stack l1Fee）；同时提取 Executed 事件的利润与 coinbase 贿赂。 */
function parseReceipt(raw: unknown, hash: string, operator: string): Receipt | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object') throw new TypeError('回执格式无效');
  const receipt = raw as Record<string, unknown>;
  if (typeof receipt.transactionHash !== 'string' || lower(receipt.transactionHash) !== hash) throw new TypeError('回执的交易哈希对不上');
  if (!isAddress(receipt.from) || lower(receipt.from) !== operator || !isAddress(receipt.to)) throw new TypeError('回执的发送账户或执行合约无效');
  const executor = lower(receipt.to);
  if (receipt.status !== '0x1' && receipt.status !== '0x0') throw new TypeError('回执没有状态');
  const feeWei = quantity(receipt.gasUsed) * quantity(receipt.effectiveGasPrice);
  let profit: bigint | null = null;
  let bribeWei: bigint | null = null;
  if (receipt.status === '0x1' && Array.isArray(receipt.logs)) {
    for (const log of receipt.logs as Record<string, unknown>[]) {
      if (typeof log?.address !== 'string' || lower(log.address) !== executor || !Array.isArray(log.topics) || log.topics[0] !== EXECUTED_TOPIC || typeof log.data !== 'string') continue;
      const reader = new AbiReader(log.data);
      profit = reader.uint(32);
      bribeWei = reader.length >= 96 ? reader.uint(64) : 0n;
    }
  }
  return {
    status: receipt.status === '0x1' ? 'success' : 'reverted',
    block: Number(quantity(receipt.blockNumber)),
    blockHash: blockHash(receipt.blockHash),
    feeWei,
    profit,
    bribeWei,
  };
}

export async function settleOpen(rpc: RpcClient, store: MevStore, operator: string, now: number, timeoutMs?: number): Promise<SettleResult> {
  const pending = store.openTxs();
  const legacy = store.legacyGroups();
  const open = [...pending, ...legacy];
  const slow = pending.filter(tx => tx.missingChecks >= MISSING_LIMIT - 1);
  const due = slow.filter(tx => tx.nextReceiptCheckAt <= now || tx.nextReceiptCheckAt > now + RECEIPT_RECHECK_MS)
    .sort((a, b) => a.nextReceiptCheckAt - b.nextReceiptCheckAt)[0];
  const deferred = new Set(slow.filter(tx => tx.nonce !== due?.nonce).map(tx => tx.hash));

  // 先读取账户当前高度/nonce/余额与 finalized 锚，再据此跳过未消费 nonce 上的已过期私有 Bundle 回执查询，避免每块 RPC 放大
  const headResults = await readBatches(rpc, [
    { method: 'eth_blockNumber', params: [] },
    { method: 'eth_getTransactionCount', params: [operator, 'latest'] },
    { method: 'eth_getBalance', params: [operator, 'latest'] },
    ...(open.length ? [{ method: 'eth_getBlockByNumber', params: ['finalized', false] }] : []),
  ], timeoutMs);

  const account: ChainAccount = { head: Number(quantity(headResults[0])), nonce: Number(quantity(headResults[1])), balance: quantity(headResults[2]) };
  if (!Number.isSafeInteger(account.head) || !Number.isSafeInteger(account.nonce)) throw new TypeError('节点的区块高度或账户 nonce 无效');

  // 1) nonce 尚未被消费（tx.nonce >= account.nonce）且已过期无回执记录的 Bundle 不可能已在规范链上链，跳过每块查回执；
  // 2) nonce 已被消费时，按同 nonce 已在活跃/重试中的记录数作为初始计数，单 nonce 最多只提升 4 条过期记录直接查回执，
  //    杜绝跨轮逐批泄漏，剩余过期行记入 deferredExpired 交由同 nonce 胜出回执或 finalizedOccupant 一次性结清。
  const idleExpired = new Set<string>();
  const deferredExpired = new Set<string>();
  const activePerNonce = new Map<number, number>();
  for (const tx of pending) {
    if (tx.status !== 'expired' || tx.missingChecks > 0 || tx.block !== null) {
      activePerNonce.set(tx.nonce, (activePerNonce.get(tx.nonce) ?? 0) + 1);
    }
  }
  for (let i = pending.length - 1; i >= 0; i--) {
    const tx = pending[i]!;
    if (tx.status !== 'expired' || tx.missingChecks > 0 || tx.block !== null) continue;
    if (tx.nonce >= account.nonce) { idleExpired.add(tx.hash); continue; }
    const count = activePerNonce.get(tx.nonce) ?? 0;
    if (count >= 4) { deferred.add(tx.hash); deferredExpired.add(tx.hash); }
    else activePerNonce.set(tx.nonce, count + 1);
  }

  // 达 MISSING_LIMIT-1 慢轮询且该 nonce 已被消耗时，按批轮转探测该 nonce 的 deferredExpired 历史哈希，
  // 即使非归档节点无法查旧高度 state trie 也能以 O(1) 命中已上链的早期过期交易，且未命中时不升级 missingChecks 防泄漏。
  const probedDeferred = new Set<string>();
  const deferredForDue = due && due.nonce < account.nonce
    ? pending.filter(tx => tx.nonce === due.nonce && deferredExpired.has(tx.hash))
    : [];
  if (deferredForDue.length && due) {
    for (const tx of takeDeferredBatch(store, 'receipt', due.nonce, deferredForDue, DEFERRED_PROBE_BATCH)) {
      deferred.delete(tx.hash);
      probedDeferred.add(tx.hash);
    }
  } else if (due) {
    deferredProbeOffsets.get(store)?.delete(due.nonce);
  }

  const checking = open.filter(tx => !deferred.has(tx.hash) && !idleExpired.has(tx.hash));
  const scheduled = new Set<string>();
  const waitForReceipt = (tx: StoredTx) => {
    if (scheduled.has(tx.hash)) return;
    const checks = Math.min(MISSING_LIMIT, tx.missingChecks + 1);
    store.waitForReceipt(tx.hash, checks, checks >= MISSING_LIMIT ? now + RECEIPT_RECHECK_MS : 0, WAITING_RECEIPT);
    scheduled.add(tx.hash);
  };
  const retrying = pending.filter(tx => tx.missingChecks > 0 && !deferred.has(tx.hash) && !idleExpired.has(tx.hash));
  if (retrying.length) store.transaction(() => { for (const tx of retrying) waitForReceipt(tx); });

  const settled: Settled[] = [];
  let fault: string | null = null;
  if (!checking.length) return { account, settled, fault, checkedLegacy: false };

  const receiptResults = await readBatches(rpc, checking.map(tx => ({ method: 'eth_getTransactionReceipt', params: [tx.hash] })), timeoutMs);
  const receipts = new Map(checking.map((tx, index) => [tx.hash, parseReceipt(receiptResults[index], tx.hash, operator)]));

  const heights = new Set<number>();
  checking.forEach(tx => {
    if (tx.block !== null) heights.add(tx.block);
    const receipt = receipts.get(tx.hash);
    if (receipt) heights.add(receipt.block);
  });
  const blockHeights = [...heights];
  const final = blockOf(headResults[3]);
  if (final.number > account.head) throw new TypeError('节点的最终区块高于最新区块');
  const [finalCount, ...blocks] = await readBatches(rpc, [
    { method: 'eth_getTransactionCount', params: [operator, toQuantity(final.number)] },
    ...blockHeights.map(height => ({ method: 'eth_getBlockByNumber', params: [toQuantity(height), false] })),
  ], timeoutMs);
  const finalNonce = Number(quantity(finalCount));
  if (!Number.isSafeInteger(finalNonce) || finalNonce > account.nonce) throw new TypeError('节点的最终 nonce 与最新账户不一致');

  const canonical = new Map<number, ReturnType<typeof blockOf>>();
  const members = new Map<number, Set<string>>();
  blockHeights.forEach((height, i) => {
    if (blocks[i] === null) return;
    const block = blockOf(blocks[i]);
    if (block.number !== height || (height === final.number && block.hash !== final.hash)) throw new TypeError('节点返回的规范区块不一致');
    canonical.set(height, block);
    const hashes = (blocks[i] as { transactions?: unknown }).transactions;
    if (Array.isArray(hashes)) members.set(height, new Set(hashes.map(blockHash)));
  });

  const listed = (tx: StoredTx, r: Receipt) => canonical.get(r.block)?.hash === r.blockHash && members.get(r.block)?.has(tx.hash);
  let occupant: Awaited<ReturnType<typeof finalizedOccupant>> = null;
  if (due && due.nonce < finalNonce && !store.hasMinedNonce(due.nonce)) {
    const group = open.filter(tx => tx.nonce === due.nonce);
    const allMissing = group.every(tx => {
      const r = receipts.get(tx.hash);
      if (r === undefined && deferredExpired.has(tx.hash)) return true;
      return r === null || (r && (tx.error === WAITING_ANCESTOR || !listed(tx, r)));
    });
    if (allMissing) {
      const unprobedCount = deferredForDue.length - probedDeferred.size;
      const occupantProbe = unprobedCount > 0
        ? takeDeferredBatch(store, 'occupant', due.nonce, deferredForDue, DEFERRED_PROBE_BATCH)
            .filter(tx => !probedDeferred.has(tx.hash))
        : [];
      try { occupant = await finalizedOccupant(rpc, operator, group, final, timeoutMs, occupantProbe); }
      catch { /* 历史状态不可读或超时：保留按原号核对 */ }
    }
  }

  const targets = new Map<number, ProofTarget>();
  for (const tx of checking) {
    const r = receipts.get(tx.hash);
    if (r && listed(tx, r) && tx.nonce < finalNonce) targets.set(r.block, { hash: tx.hash, purpose: 'receipt' });
  }
  if (occupant) {
    const height = occupant.block.number, previous = canonical.get(height);
    if (previous && previous.hash !== occupant.block.hash) occupant = null;
    else {
      canonical.set(height, occupant.block);
      if (!targets.has(height)) targets.set(height, { hash: due!.hash, purpose: 'occupant' });
    }
  }
  const proven = await finalizedBlocks(rpc, store, final, canonical, targets, now, timeoutMs);
  if (occupant && proven.get(occupant.block.number)?.hash !== occupant.block.hash) occupant = null;
  const known = occupant && store.knownOccupant(occupant.hash, due!.nonce);
  const archivedFinal = occupant && known && !known.current && known.finalReceipt && known.tx.feeWei !== null &&
    known.tx.block === occupant.block.number && known.tx.blockHash === occupant.block.hash;

  const verifiedNonces = new Map<number, { hash: string; feeWei: bigint }>();
  const unchangedLegacy = new Map<number, { hash: string; blockHash: string; at: number }>();
  checking.forEach(tx => {
    const r = receipts.get(tx.hash), block = r ? proven.get(r.block) : undefined;
    if (!r || !block || block.hash !== r.blockHash || !listed(tx, r) || tx.nonce >= finalNonce) return;
    const previous = verifiedNonces.get(tx.nonce);
    if (previous && previous.hash !== tx.hash) throw new TypeError('同一 nonce 的规范回执互相冲突');
    if (occupant && due?.nonce === tx.nonce && occupant.hash !== tx.hash) throw new TypeError('最终回执与占号交易不一致');
    verifiedNonces.set(tx.nonce, { hash: tx.hash, feeWei: r.feeWei });
    const at = block.timestamp * 1000;
    if (tx.status === r.status && tx.feeWei === r.feeWei && tx.profit === r.profit &&
        tx.block === r.block && tx.settledAt !== null && utcDayStart(tx.settledAt) === utcDayStart(at)) {
      unchangedLegacy.set(tx.nonce, { hash: tx.hash, blockHash: r.blockHash, at });
    }
  });

  store.transaction(() => {
    if (known && !archivedFinal) {
      if (known.tx.status === 'replaced' || known.tx.status === 'lost' || known.tx.status === 'expired') store.resumeOccupant(known.tx.hash);
      else if (!known.current && (known.tx.status === 'success' || known.tx.status === 'reverted')) store.reopenLegacy(known.tx);
    }
    const minedNonces = new Map<number, { block: number; blockHash: string }>();
    const waitingNonces = new Set<number>();
    const visible = new Set<string>();
    for (const tx of legacy) {
      const confirmed = unchangedLegacy.get(tx.nonce);
      if (!confirmed || (confirmed.hash !== tx.hash && tx.status !== 'replaced')) { store.reopenLegacy(tx); continue; }
      if (confirmed.hash === tx.hash) store.identifyLegacy(tx.hash, confirmed.blockHash, confirmed.at);
      visible.add(tx.hash); minedNonces.set(tx.nonce, { block: receipts.get(confirmed.hash)!.block, blockHash: confirmed.blockHash });
    }
    let firstUnresolved = Infinity;
    for (const { nonce } of open) if (!verifiedNonces.has(nonce) && !store.hasMinedNonce(nonce)) firstUnresolved = Math.min(firstUnresolved, nonce);

    checking.forEach(tx => {
      if (visible.has(tx.hash)) return;
      const winner = verifiedNonces.get(tx.nonce);
      if (winner && winner.hash !== tx.hash) return;
      const receipt = receipts.get(tx.hash);
      if (!receipt || !listed(tx, receipt)) {
        if (tx.block === null || !tx.blockHash) return;
        const previous = canonical.get(tx.block);
        if (previous && previous.hash !== tx.blockHash) { store.forgetReceipt(tx.hash); scheduled.delete(tx.hash); }
        else {
          visible.add(tx.hash); waitingNonces.add(tx.nonce);
          if (tx.nonce < finalNonce) waitForReceipt(tx);
        }
        return;
      }
      visible.add(tx.hash);
      if (receipt.block <= final.number && finalNonce > tx.nonce && proven.get(receipt.block)?.hash !== receipt.blockHash) {
        const checks = Math.min(MISSING_LIMIT, tx.missingChecks + 1);
        store.observeReceipt(tx.hash, receipt.block, receipt.blockHash, receipt.status, receipt.feeWei, WAITING_ANCESTOR,
          checks, checks >= MISSING_LIMIT ? now + RECEIPT_RECHECK_MS : 0);
        waitingNonces.add(tx.nonce);
        return;
      }
      if (receipt.block > final.number || finalNonce <= tx.nonce || tx.nonce > firstUnresolved) {
        store.observeReceipt(tx.hash, receipt.block, receipt.blockHash, receipt.status, receipt.feeWei, WAITING_FINALITY);
        waitingNonces.add(tx.nonce);
        return;
      }
      store.settleTx(tx.hash, receipt.status, proven.get(receipt.block)!.timestamp * 1000, {
        block: receipt.block, blockHash: receipt.blockHash, feeWei: receipt.feeWei, bribeWei: receipt.bribeWei, profit: receipt.profit,
      });
      settled.push({ tx, status: receipt.status });
      minedNonces.set(tx.nonce, { block: receipt.block, blockHash: receipt.blockHash });
    });

    open.forEach(tx => {
      if (occupant && due?.nonce === tx.nonce && (!known || archivedFinal)) {
        const { block, hash } = occupant, status = known ? 'replaced' : 'lost';
        store.settleTx(tx.hash, status, now, { block: block.number, blockHash: block.hash, error: `最终区块中的交易 ${hash} 占用了该 nonce` });
        settled.push({ tx, status });
        if (!known) fault = `热钱包的 nonce ${tx.nonce} 被不属于本模块的交易占用（${hash}），请核对后再开始实盘`;
        return;
      }
      if (visible.has(tx.hash) || waitingNonces.has(tx.nonce)) return;
      if (minedNonces.has(tx.nonce) || store.hasMinedNonce(tx.nonce)) {
        store.settleTx(tx.hash, 'replaced', now, minedNonces.get(tx.nonce));
        settled.push({ tx, status: 'replaced' });
        return;
      }
      if (deferred.has(tx.hash) || idleExpired.has(tx.hash) || probedDeferred.has(tx.hash)) return;
      if (tx.nonce < finalNonce || tx.missingChecks > 0) { waitForReceipt(tx); return; }
      if (tx.nonce < account.nonce) return;
      const grace = tx.submitMode === 'public_rpc' ? EXPIRE_GRACE_BLOCKS : EXPIRE_GRACE_BLOCKS_BUNDLE;
      if (tx.status !== 'expired' && account.head > tx.deadlineBlock + grace) {
        if (store.expireTx(tx.hash, tx.error)) {
          settled.push({ tx, status: 'expired' });
        }
      }
    });
    if (due && (minedNonces.has(due.nonce) || (occupant && (!known || archivedFinal)))) {
      deferredProbeOffsets.get(store)?.delete(due.nonce);
    }
    if (fault) store.writeState('fault', fault, now);
  });

  return { account, settled, fault, checkedLegacy: legacy.length > 0 };
}

export interface SendRecordedOptions {
  submitMode?: EthSubmitMode;
  targetBlockNumber?: number;
  blockSpan?: number;
  builderEndpoints?: readonly string[];
  identityPrivateKey?: string;
  /** 可选额外前缀交易（如本地 Mempool 2-tx Backrun 时传 [victimRawTx, arbRawTx]）。 */
  bundleTxs?: readonly Hex[];
  fetchImpl?: EthFetchImpl;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SendRecordedResult {
  accepted: boolean;
  error: string | null;
  rejected: boolean;
  unknown: boolean;
  bundleHash: string | null;
  builderResults: BuilderEndpointResult[];
}

/** 按配置提交通道发出已入库交易；私有模式严禁回落公开内存池，L213/L220 不确定结果保持 unknown 走链上收敛。 */
export async function sendRecorded(
  rpc: RpcClient,
  store: MevStore,
  tx: { hash: string; raw: string; nonce?: number },
  options: SendRecordedOptions | number = {},
): Promise<SendRecordedResult> {
  const opts: SendRecordedOptions = typeof options === 'number' ? { timeoutMs: options, submitMode: 'public_rpc' } : options;
  const mode: EthSubmitMode = opts.submitMode ?? 'public_rpc';

  if (mode === 'bundle' || mode === 'private_tx') {
    const endpoints = opts.builderEndpoints ?? [];
    const targetBlockNumber = opts.targetBlockNumber ?? 1;
    const res = mode === 'bundle'
      ? await submitEthBundle({
          txs: opts.bundleTxs && opts.bundleTxs.length > 0 ? opts.bundleTxs : [tx.raw],
          txHash: tx.hash,
          nonce: tx.nonce,
          targetBlockNumber,
          builderEndpoints: endpoints,
          identityPrivateKey: opts.identityPrivateKey ?? '',
          blockSpan: opts.blockSpan ?? 1,
          timeoutMs: opts.timeoutMs,
          fetchImpl: opts.fetchImpl,
          signal: opts.signal,
        })
      : await submitEthPrivateTx({
          rawTx: tx.raw,
          txHash: tx.hash,
          nonce: tx.nonce,
          targetBlockNumber,
          builderEndpoints: endpoints,
          identityPrivateKey: opts.identityPrivateKey,
          blockSpan: opts.blockSpan ?? 1,
          timeoutMs: opts.timeoutMs,
          fetchImpl: opts.fetchImpl,
          signal: opts.signal,
        });

    const firstBundleHash = res.results.find(r => r.accepted && r.bundleHash)?.bundleHash ?? null;
    if (res.outcome === 'accepted') {
      store.markSendOutcome(tx.hash, 'sent', null, firstBundleHash);
      return { accepted: true, error: null, rejected: false, unknown: false, bundleHash: firstBundleHash, builderResults: res.results };
    }
    if (res.notSent) {
      // 未发起任何网络投递，绝无在途可能，立即标记过期以免卡住后续 nonce
      store.markSendOutcome(tx.hash, 'expired', (res.error ?? '本地校验未发出').slice(0, 200));
      return { accepted: false, error: res.error, rejected: true, unknown: false, bundleHash: null, builderResults: res.results };
    }
    const errText = (res.error ?? '私有通道投递未获确认').slice(0, 200);
    store.markSendOutcome(tx.hash, 'unknown', errText);
    return {
      accepted: false,
      error: errText,
      rejected: res.allDeterministicRejected && !res.hasUnknownOutcome,
      unknown: res.hasUnknownOutcome || !res.allDeterministicRejected,
      bundleHash: null,
      builderResults: res.results,
    };
  }

  // public_rpc 模式
  try {
    const echoed = await rpc.request('eth_sendRawTransaction', [tx.raw], opts.timeoutMs);
    if (typeof echoed !== 'string' || lower(echoed) !== tx.hash) throw new Error('节点回显的交易哈希不符，继续按原哈希核对');
    store.markSendOutcome(tx.hash, 'sent');
    return { accepted: true, error: null, rejected: false, unknown: false, bundleHash: null, builderResults: [] };
  } catch (error) {
    const message = error instanceof Error ? error.message : '未知错误';
    if (error instanceof RpcError && /^(?:already known|known transaction|already imported)\b/i.test(message)) {
      store.markSendOutcome(tx.hash, 'sent');
      return { accepted: true, error: null, rejected: false, unknown: false, bundleHash: null, builderResults: [] };
    }
    const isTransient = error instanceof RpcError && (
      error.code === -32603 || error.code === -32005 || error.code === 408 || error.code === 429
      || (error.code >= 500 && error.code < 600)
      || /\b(timeout|timed out|rate.?limit|too many requests|internal error|service unavailable|temporarily unavailable|try again)\b/i.test(message)
    );
    const isRejected = error instanceof RpcError && !isTransient;
    store.markSendOutcome(tx.hash, 'unknown', message.slice(0, 200));
    return { accepted: false, error: message.slice(0, 200), rejected: isRejected, unknown: !isRejected, bundleHash: null, builderResults: [] };
  }
}
