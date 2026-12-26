import { isMorphoNonDebtCall, TokenAmount } from './ethereum-sync.ts';
import type { ExternalArbStore } from './store.ts';
import type { BridgeProof, OnchainTxRow, SyncCursorRecord } from './types.ts';

function exactTransfer(row: OnchainTxRow, proof: BridgeProof, sign: number) {
  if (!row.txStatus || row.usdcDelta || row.action === 'ambiguous') return false;
  try {
    const flows = JSON.parse(row.otherTokenFlowsJson);
    if (Object.keys(flows).some(k => k !== 'bridgeAmounts' && k !== 'sUSDat')) return false;
    const raw = flows.bridgeAmounts;
    const deltas = { apxUSD: raw.apx, apyUSD: raw.apy, sUSDat: raw.susdat };
    return Object.entries(deltas).every(([k, v]) => typeof v === 'string' && /^-?\d+(?:\.\d{1,18})?$/.test(v)
      && new TokenAmount(v).times('1e18').eq(k === proof.token ? new TokenAmount(proof.raw).times(sign) : 0));
  } catch { return false; }
}

// 仅在链、钱包、消息、两端交易、方向和原始数量均可一一对应时，才允许成本跨池流转。
export function bridgePairs(rows: readonly OnchainTxRow[]) {
  const eth = new Map<string, OnchainTxRow>();
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.chain !== 'bsc') eth.set(row.walletHash + row.txHash, row);
    else if (row.bridge) for (const id of [row.bridge.messageId, row.bridge.ethHash, row.txHash]) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const pairs = new Map<OnchainTxRow, BridgeProof>();
  for (const row of rows) {
    const p = row.bridge;
    if (row.chain !== 'bsc' || !p || [p.messageId, p.ethHash, row.txHash].some(id => counts.get(id) !== 1)) continue;
    const other = eth.get(row.walletHash + p.ethHash);
    if (!other?.ccipFlagged || (p.toBsc ? other.tsMs >= row.tsMs : row.tsMs >= other.tsMs)) continue;
    if (!exactTransfer(other, p, p.toBsc ? -1 : 1) || !exactTransfer(row, p, p.toBsc ? 1 : -1)) continue;
    pairs.set(other, p);
    pairs.set(row, p);
  }
  return pairs;
}

export function readWalletLedger(store: ExternalArbStore, streams: readonly SyncCursorRecord[],
  legacy: OnchainTxRow[], until: number) {
  const cursors = new Map(streams.map(s => [s.streamKey, s]));
  const rows: OnchainTxRow[] = [];
  const replaced = new Set<string>();
  const debtGaps = new Set<string>();
  for (const s of streams) {
    if (!s.walletHash || s.streamKey !== 'eth:wallet:' + s.walletHash) continue;
    if (!s.cursorMs) { debtGaps.add(s.walletHash); continue; }
    const wallet = s.walletHash;
    replaced.add(wallet);
    const staged = store.walletEvents(s.streamKey, until);
    // 从区块 0 保留单边建仓候选，但其他币对的同管理器 NFT 不属于 Apyx。
    const touchesCore = (r: OnchainTxRow) => r.apxDelta !== 0 || r.apyDelta !== 0 || r.otherTokenFlowsJson.includes('"sUSDat":');
    const positions = new Set(staged.filter(touchesCore).map(r => r.lpPositionKey).filter(Boolean));
    const debt = cursors.get('eth:debt:' + wallet);
    const events = debt?.cursorMs ? store.walletEvents(debt.streamKey, until).filter(e => e.blockNumber <= s.cursorBlock) : [];
    const relevant = new Set(events.map(e => e.txHash));
    const active = relevant.size > 0 || staged.some(touchesCore);
    const eth = staged.filter(r => {
      if (r.chain !== 'ethereum' || relevant.has(r.txHash) || touchesCore(r)) return true;
      if (r.lpPositionKey) return positions.has(r.lpPositionKey);
      // 其他空投、无关贷款和通用路由不因钱包被观察就变为 Apyx 盈亏。
      if (r.protocol === 'merkl_reward' || r.action === 'other_market') return false;
      return active && (r.protocol === 'morpho_blue' || r.ccipFlagged || r.action === 'lp_ambiguous');
    });
    if (!debt?.cursorMs || debt.status !== 'ok' || debt.cursorBlock !== s.cursorBlock) debtGaps.add(wallet);
    if (debt?.cursorMs) {
      const byHash = new Map(eth.map(row => [row.txHash, row]));
      for (const row of eth) {
        if (row.protocol !== 'morpho_blue' || row.blockNumber > debt.cursorBlock) continue;
        // 直接借还和日志缺失构成反证，不能用一个空页认定没有债务。
        if (!['0x50d8cd4b', '0x20b76e81'].includes(row.methodId?.toLowerCase() ?? '')) row.debtEvents = [];
      }
      for (const event of events) {
        const target = byHash.get(event.txHash);
        if (!target) eth.push(event);
        else if (target.blockNumber === event.blockNumber && target.tsMs === event.tsMs
          && (target.txIndex === undefined || target.txIndex === event.txIndex) && target.txStatus === 1) {
          target.txIndex = event.txIndex;
          target.debtEvents = event.debtEvents;
        } else {
          debtGaps.add(wallet);
          // Never settle a cycle from a mixture of pre- and post-reorg logs.
          for (const row of eth) delete row.debtEvents;
          break;
        }
      }
    }
    const bsc = cursors.get('bsc:wallet:' + wallet);
    if (bsc?.cursorMs && bsc.status === 'ok') {
      const other = store.walletEvents(bsc.streamKey, until);
      if (bridgePairs([...eth, ...other]).size) rows.push(...other);
    }
    rows.push(...eth);
  }
  for (const row of legacy) {
    if (replaced.has(row.walletHash)) continue;
    if (row.protocol === 'morpho_blue' && isMorphoNonDebtCall(row.toAddress, row.methodId)) row.action = 'non_debt';
    rows.push(row);
  }
  rows.sort((a, b) => a.tsMs - b.tsMs || a.blockNumber - b.blockNumber
    || (a.txIndex ?? 0) - (b.txIndex ?? 0) || a.txHash.localeCompare(b.txHash));
  return { rows, debtGaps: debtGaps.size };
}
