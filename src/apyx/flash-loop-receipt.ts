import { keccak256 } from '../aster/eip712.ts';
import { bytesOf, eventTopic, isAddress, lower } from '../mev/codec.ts';
import { decodeUint256 } from './abi.ts';
import { APYX_CONTRACTS } from './contracts.ts';
import {
  decodePositionAdjustedLog,
  MORPHO_LOOP_EQUITY_BUDGET_UPDATED_TOPIC,
  MORPHO_LOOP_POSITION_ADJUSTED_TOPIC,
} from './flash-loop-codec.ts';

export interface FlashLoopReceipt {
  transactionHash?: unknown;
  from?: unknown;
  to?: unknown;
  blockNumber?: unknown;
  blockHash?: unknown;
  status?: unknown;
  gasUsed?: unknown;
  effectiveGasPrice?: unknown;
  logs?: unknown;
  logsBloom?: unknown;
}

export type LoopSettlement =
  | { kind: 'open'; collateral: bigint; debt: bigint; shares: bigint; equity: bigint }
  | { kind: 'deloop'; withdrawn: bigint; spent: bigint | null; assets: bigint; shares: bigint; proceeds: bigint }
  | { kind: 'operator_repay'; assets: bigint; shares: bigint };

interface EventLog {
  address: string;
  topics: string[];
  data: string;
  index: bigint | null;
}

const morpho = lower(APYX_CONTRACTS.morphoBlue);
const supplyTopic = eventTopic('SupplyCollateral(bytes32,address,address,uint256)');
const borrowTopic = eventTopic('Borrow(bytes32,address,address,address,uint256,uint256)');
const withdrawTopic = eventTopic('WithdrawCollateral(bytes32,address,address,address,uint256)');
const repayTopic = eventTopic('Repay(bytes32,address,address,uint256,uint256)');
const saleTopic = eventTopic('CollateralSaleSettled(uint256,uint256)');
const transferTopic = eventTopic('Transfer(address,address,uint256)');
const zeroBloom = '0x' + '0'.repeat(512);
function bloomMask(value: string): bigint {
  const hash = keccak256(bytesOf(value));
  return [0, 2, 4].reduce((mask, offset) =>
    mask | (1n << BigInt(((hash[offset]! << 8) | hash[offset + 1]!) & 2047)), 0n);
}
const budgetMask = bloomMask(MORPHO_LOOP_EQUITY_BUDGET_UPDATED_TOPIC);
const adjustmentMask = bloomMask(MORPHO_LOOP_POSITION_ADJUSTED_TOPIC);

function receiptLogs(receipt: FlashLoopReceipt): EventLog[] | null {
  if (!Array.isArray(receipt.logs)) return null;
  const result: EventLog[] = [];
  for (const log of receipt.logs) {
    if (!log || log.removed === true || !isAddress(log.address) || !Array.isArray(log.topics)
      || !log.topics.every((t: unknown) => typeof t === 'string' && /^0x[\da-f]{64}$/i.test(t))
      || typeof log.data !== 'string' || !/^0x(?:[\da-f]{2})*$/i.test(log.data)) return null;
    if ((log.transactionHash !== undefined && lower(String(log.transactionHash)) !== lower(String(receipt.transactionHash)))
      || (log.blockHash !== undefined && lower(String(log.blockHash)) !== lower(String(receipt.blockHash)))) return null;
    const index = typeof log.logIndex === 'string' && /^0x[\da-f]+$/i.test(log.logIndex) ? BigInt(log.logIndex) : null;
    result.push({ address: lower(log.address), topics: log.topics.map(lower), data: lower(log.data), index });
  }
  return result;
}

// The withdrawal transfer precedes the route. Consecutive log indices through PositionAdjusted
// prove that a legacy receipt did not omit an intermediate collateral refund.
function collateralSpent(logs: EventLog[], vault: string, withdrawn: bigint, adjustment: EventLog): bigint | null {
  const sales = logs.filter(log => log.address === vault && log.topics[0] === saleTopic);
  if (sales.length > 0) {
    const sale = sales[0]!;
    if (sales.length !== 1 || sale.topics.length !== 1 || sale.data.length !== 130 || decodeUint256(sale.data, 0) !== withdrawn) return null;
    const spent = decodeUint256(sale.data, 1);
    return spent <= withdrawn ? spent : null;
  }
  const vaultWord = '0x' + vault.slice(2).padStart(64, '0');
  const morphoWord = '0x' + morpho.slice(2).padStart(64, '0');
  const token = lower(APYX_CONTRACTS.apyUsd);
  const start = logs.findIndex(l => l.address === token && l.topics[0] === transferTopic && l.topics[1] === morphoWord
    && l.topics[2] === vaultWord && l.data.length === 66 && decodeUint256(l.data, 0) === withdrawn);
  const end = logs.indexOf(adjustment);
  if (start < 0 || start >= end || logs[start]!.index === null) return null;
  let spent = 0n;
  for (let i = start + 1; i <= end; i++) {
    const log = logs[i]!;
    if (log.index !== logs[start]!.index! + BigInt(i - start)) return null;
    if (log.address !== token || log.topics[0] !== transferTopic) continue;
    if (log.topics.length !== 3 || log.data.length !== 66) return null;
    const amount = decodeUint256(log.data, 0);
    if (log.topics[1] === vaultWord) spent += amount;
    if (log.topics[2] === vaultWord) spent -= amount;
  }
  return spent > withdrawn ? null : spent > 0n ? spent : 0n;
}

export function matchesLoopReceipt(receipt: FlashLoopReceipt, hash: string, sender: string): boolean {
  return typeof receipt.transactionHash === 'string' && lower(receipt.transactionHash) === lower(hash)
    && (receipt.from === undefined || (isAddress(receipt.from) && lower(receipt.from) === lower(sender)));
}

/** A legacy open omits the budget event only when no equity was spent. A partial log array alone cannot prove that. */
function equitySpent(logs: EventLog[], vault: string, bloom: unknown): bigint | null {
  const budgets = logs.filter(l => l.address === vault && l.topics[0] === MORPHO_LOOP_EQUITY_BUDGET_UPDATED_TOPIC);
  if (budgets.length === 0) {
    if (typeof bloom !== 'string' || !/^0x[\da-f]{512}$/i.test(bloom)) return null;
    const bits = BigInt(bloom);
    return (bits & adjustmentMask) === adjustmentMask && (bits & budgetMask) !== budgetMask ? 0n : null;
  }
  const budget = budgets[0]!;
  if (budgets.length !== 1 || budget.topics.length !== 1 || budget.data.length !== 130) return null;
  const before = decodeUint256(budget.data, 0);
  const after = decodeUint256(budget.data, 1);
  return before >= after ? before - after : null;
}

/** Read the movements made by this vault in this market. Routers and third parties may use Morpho in the same receipt. */
export function decodeLoopSettlement(
  receipt: FlashLoopReceipt,
  kind: LoopSettlement['kind'],
  vaultAddress: string,
  operator: string,
  marketId: string,
  routerAddress?: string,
  flashAmountRaw?: string,
): LoopSettlement | null {
  const vault = lower(vaultAddress);
  if (!isAddress(vault) || !isAddress(operator) || !/^0x[\da-f]{64}$/i.test(marketId)) return null;
  if (receipt.to !== undefined && (!isAddress(receipt.to) || lower(receipt.to) !== vault)) return null;
  const logs = receiptLogs(receipt);
  if (!logs) return null;
  // The old vault returns (0, 0) before making a Morpho call or emitting a log. A synthetic or truncated receipt is insufficient.
  if (kind === 'operator_repay' && logs.length === 0 && receipt.logsBloom === zeroBloom) return { kind, assets: 0n, shares: 0n };
  const actions = logs.filter(l => l.address === vault && l.topics[0] === MORPHO_LOOP_POSITION_ADJUSTED_TOPIC);
  if (actions.length !== 1) return null;
  const action = decodePositionAdjustedLog(actions[0], vault);
  const actionCode = kind === 'open' ? 1 : kind === 'deloop' ? 2 : 5;
  if (!action || action.actionType !== actionCode || action.caller !== lower(operator)) return null;
  const expectedRouter = kind === 'operator_repay' ? morpho : routerAddress?.toLowerCase();
  if (expectedRouter && action.router !== expectedRouter) return null;

  const vaultWord = vault.slice(2).padStart(64, '0');
  const indexedVault = '0x' + vaultWord;
  const market = logs.filter(l => l.address === morpho && l.topics[1] === lower(marketId));
  // Borrow/WithdrawCollateral have a non-indexed caller and indexed onBehalf/receiver.
  const withdrawals = (topic: string) => market.filter(l => l.topics.length === 4 && l.topics[0] === topic
    && l.topics[2] === indexedVault && l.topics[3] === indexedVault && l.data.slice(2, 66) === vaultWord);
  // SupplyCollateral/Repay have indexed caller and onBehalf.
  const deposits = (topic: string) => market.filter(l => l.topics.length === 4 && l.topics[0] === topic
    && l.topics[2] === indexedVault && l.topics[3] === indexedVault);
  if (kind === 'open') {
    const equity = equitySpent(logs, vault, receipt.logsBloom);
    const supplied = deposits(supplyTopic);
    const borrowed = withdrawals(borrowTopic);
    if (equity === null || action.amount0 <= 0n || supplied.length !== 1 || supplied[0]!.data.length !== 66
      || decodeUint256(supplied[0]!.data, 0) !== action.amount0 || borrowed.length > 1) return null;
    const borrow = borrowed[0];
    if ((!borrow && (action.amount1 > 0n || (flashAmountRaw !== undefined && BigInt(flashAmountRaw) > 0n)))
      || (borrow && (borrow.data.length !== 194 || decodeUint256(borrow.data, 2) === 0n))) return null;
    return { kind, equity, collateral: action.amount0, debt: action.amount1, shares: borrow ? decodeUint256(borrow.data, 2) : 0n };
  }

  const repayments = deposits(repayTopic);
  if (repayments.length > 1) return null;
  const repay = repayments[0];
  if (repay && (repay.data.length !== 130 || decodeUint256(repay.data, 0) !== action.amount0)) return null;
  if (!repay && action.amount0 !== 0n) return null;
  const shares = repay ? decodeUint256(repay.data, 1) : 0n;
  if (kind === 'operator_repay') return shares === action.amount1 ? { kind, assets: action.amount0, shares } : null;
  const withdrawn = withdrawals(withdrawTopic);
  if (withdrawn.length !== 1 || withdrawn[0]!.data.length !== 130 || action.amount1 <= 0n) return null;
  const collateral = decodeUint256(withdrawn[0]!.data, 1);
  return collateral > 0n ? { kind, withdrawn: collateral, spent: collateralSpent(logs, vault, collateral, actions[0]!),
    assets: action.amount0, shares, proceeds: action.amount1 } : null;
}
