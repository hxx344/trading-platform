import { APYX_CONTRACTS, MORPHO_APY_USDC_MARKET_ID } from '../../../apyx/contracts.ts';
import { eventTopic } from '../../../mev/codec.ts';
import { isObj, round2 } from '../types.ts';
import type { ExternalArbReport, MorphoEvent, OnchainTxRow } from './types.ts';

// https://github.com/morpho-org/morpho-blue/blob/main/src/libraries/EventsLib.sol
export const DEBT_TOPICS = {
  borrow: eventTopic('Borrow(bytes32,address,address,address,uint256,uint256)'),
  repay: eventTopic('Repay(bytes32,address,address,uint256,uint256)'),
  liquidate: eventTopic('Liquidate(bytes32,address,address,uint256,uint256,uint256,uint256,uint256)'),
} as const;

export function uint(value: unknown): number {
  if (typeof value !== 'string' && typeof value !== 'number') return NaN;
  if (!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(String(value))) return NaN;
  return Number.isSafeInteger(Number(value)) ? Number(value) : NaN;
}

export function readDebtEvent(raw: unknown, kind: MorphoEvent['kind'], owner: string) {
  const borrower = kind === 'borrow' ? 2 : 3;
  const expectedLength = kind === 'borrow' ? 3 : kind === 'repay' ? 2 : 5;
  if (!isObj(raw) || raw.removed || String(raw.address).toLowerCase() !== APYX_CONTRACTS.morphoBlue.toLowerCase()
    || !Array.isArray(raw.topics) || raw.topics.length !== 4
    || !raw.topics.every((s: unknown) => typeof s === 'string' && /^0x[0-9a-f]{64}$/i.test(s))
    || String(raw.topics[0]).toLowerCase() !== DEBT_TOPICS[kind]
    || String(raw.topics[1]).toLowerCase() !== MORPHO_APY_USDC_MARKET_ID
    || String(raw.topics[borrower]).toLowerCase() !== '0x' + owner.slice(2).toLowerCase().padStart(64, '0')
    || typeof raw.data !== 'string' || !/^0x[0-9a-f]+$/i.test(raw.data) || raw.data.length !== expectedLength * 64 + 2
    || !/^0x[\da-f]{64}$/i.test(String(raw.transactionHash))) throw new Error('Morpho 日志身份或格式不符');
  const offset = kind === 'borrow' ? 66 : 2;
  const assets = BigInt('0x' + raw.data.slice(offset, offset + 64));
  const shares = BigInt('0x' + raw.data.slice(offset + 64, offset + 128));
  const logIndex = uint(raw.logIndex), txIndex = uint(raw.transactionIndex);
  const blockNumber = uint(raw.blockNumber), tsMs = uint(raw.timeStamp) * 1000;
  if (!(blockNumber > 0 && tsMs > 0 && logIndex >= 0 && txIndex >= 0)
    || (kind !== 'liquidate' && (!shares || !assets))) throw new Error('Morpho 借还事件缺少金额、份额或顺序');
  const event: MorphoEvent = { kind, assets: assets.toString(), shares: shares.toString(), logIndex };
  return { event, txHash: String(raw.transactionHash).toLowerCase(), blockNumber, tsMs, txIndex };
}

// 全部输入按链上顺序重放，窗口只筛选收支和结清时点。份额用整数，不能以“相差不到 1 美元”判断清偿。
export function morphoInterest(rows: readonly OnchainTxRow[], start: number | null, excluded: ReadonlySet<string>) {
  const usd = (v: bigint) => round2(Number(v) / 1e6);
  const cycles: NonNullable<ExternalArbReport['apyxOnchainArb']['morphoStatus']['cycles']> = [];
  const wallets = new Map<string, {
    shares: bigint; principal: bigint; borrowed: bigint; openedAt: number; wallet: string; blocked: boolean;
  }>();
  let borrowed = 0n, repaid = 0n, interest = 0n, open = 0n;
  let closedCycles = 0, pendingCount = 0, openCycles = 0, nonDebt = 0;
  for (const row of rows) {
    if (row.txStatus !== 1 || row.chain === 'bsc' || (row.protocol !== 'morpho_blue' && !row.debtEvents?.length)) continue;
    const inWindow = start === null || row.tsMs >= start;
    const automated = row.automatedSource !== null || excluded.has(row.txHash.toLowerCase());
    const w = wallets.get(row.walletHash) ?? {
      shares: 0n, principal: 0n, borrowed: 0n, openedAt: row.tsMs, wallet: row.walletRef, blocked: false,
    };
    wallets.set(row.walletHash, w);
    if (!row.debtEvents?.length) {
      if (row.debtEvents || row.action === 'non_debt') {
        if (inWindow) nonDebt++;
      } else if (row.usdcDelta !== 0 || row.action !== 'collateral') {
        w.blocked = true;
        if (!automated) pendingCount++;
      }
      continue;
    }
    for (const e of row.debtEvents) {
      const assets = BigInt(e.assets), shares = BigInt(e.shares);
      if (automated || e.kind === 'liquidate' || (e.kind === 'repay' && shares > w.shares)) w.blocked = true;
      if (w.blocked) { pendingCount++; continue; }
      if (e.kind === 'borrow') {
        if (w.shares === 0n) w.openedAt = row.tsMs;
        w.borrowed += assets;
        w.shares += shares;
        w.principal += assets;
        if (inWindow) borrowed += assets;
      } else {
        w.shares -= shares;
        w.principal -= assets;
        if (inWindow) repaid += assets;
        if (w.shares === 0n) {
          if (w.principal > 0n) { pendingCount++; w.blocked = true; }
          else if (inWindow) {
            closedCycles++;
            interest -= w.principal;
            cycles.push({ wallet: w.wallet, openedAt: w.openedAt, closedAt: row.tsMs, borrowed: usd(w.borrowed),
              repaid: usd(w.borrowed - w.principal), interest: usd(-w.principal) });
          }
          w.borrowed = 0n;
          w.principal = 0n;
        }
      }
    }
  }
  for (const w of wallets.values()) {
    if (w.blocked || !w.shares) continue;
    openCycles++;
    cycles.push({ wallet: w.wallet, openedAt: w.openedAt, closedAt: null, borrowed: usd(w.borrowed),
      repaid: usd(w.borrowed - w.principal), interest: null });
    if (w.principal > 0n) open += w.principal;
  }
  return {
    nonDebt, pendingCount, closedCycles, openCycles,
    ...(cycles.length ? { cycles: cycles.slice(-50).reverse() } : {}),
    borrowedUsdc: usd(borrowed), repaidUsdc: usd(repaid), openDebtUsdc: usd(open),
    closedInterestCostUsd: closedCycles ? usd(interest) : null,
  };
}
