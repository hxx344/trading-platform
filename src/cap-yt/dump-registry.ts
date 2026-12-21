// 服务端私有 $CAP 主力充币 Upbit 追踪地址注册表与事件脱敏归类器（docs/cap-yt.md）。
// 严禁被 web/src/** 或前端共享模块 import；所有对外/落盘数据必须先映射为 key / roleLabel / shortHex / 16位指纹。
import { createHash } from 'node:crypto';
import { shortHex } from './contracts.ts';
import {
  CAP_DUMP_BASELINE,
  CAP_DUMP_WALLET_META,
  type CapDumpBaselineSpec,
  type CapDumpWalletMeta,
  type SanitizedCapTransferSignal,
} from './dump-model.ts';

export { CAP_DUMP_BASELINE };
export type { CapDumpBaselineSpec, SanitizedCapTransferSignal };

export interface TrackedCapDumpWalletSpec extends CapDumpWalletMeta {
  address: string;
}

export interface UpbitDepositChannelSpec {
  key: string;
  address: string;
  label: string;
  addrShort: string;
}

export const CAP_DUMP_SAFE_ADDRESS = '0x6b0017894a3e2a19de59aab7941f6f1dca0ed596';
export const CAP_DUMP_UPBIT_HOT_ADDRESS = '0xbda42621f415c1249daa2b6adf19668b23bccc6e';
export const CAP_DUMP_UPBIT_COLD_ADDRESS = '0x9699c615b271020db668ddcf5b24bfcdf29d5d47';
export const CAP_DUMP_BYBIT_HOT_ADDRESS = '0xf89d7b9c864f589bbf53a82105107622b35eaa40';

export const CAP_DUMP_BYBIT_STAGING_DEPOSITS = new Set<string>([
  '0xf5540427741ade414f1b1b6facd7df38d8831b78',
  '0xc26dc312bafac786995cb54bd5d3d78828e06705',
]);

const WALLET_ADDRESS_BY_KEY: Record<string, string> = {
  safe_6b00: CAP_DUMP_SAFE_ADDRESS,
  burner_6c40: '0x6c40730565aff69d33fcb2a3dfa1a1e2c6e69dd5',
  burner_27e8: '0x27e8c820beca05139048497a00dc6965d948f3ae',
  res_0de2: '0x0de2fa58b705059031a0e0cdba0c025685a1fc6d',
  res_3c4b: '0x3c4bc95faf6a5e36097043663783ad63741997f0',
  res_1f53: '0x1f53919b12f593df4ed4cc3820edd814adb1703f',
  res_ff7d: '0xff7d53d5033d94954401745230a64e9bb2486c50',
  res_434d: '0x434d312416f22828a8acca87762c90522dba2093',
  bithumb_01f9: '0x01f93dae651e79125dc6316ea8fd017f12ec0a43',
  upbit_hot: CAP_DUMP_UPBIT_HOT_ADDRESS,
  watch_7a84: '0x7a84c1f1aa344d466b0f161f57b0321b98faf6ee',
};

/** 经链上交易图谱核实的 $CAP 追踪钱包完整注册表（仅服务端使用）。 */
export const CAP_DUMP_TRACKED_WALLETS: readonly TrackedCapDumpWalletSpec[] = CAP_DUMP_WALLET_META.map(meta => {
  const addr = WALLET_ADDRESS_BY_KEY[meta.key];
  if (!addr) throw new Error(`Missing address mapping for cap dump wallet: ${meta.key}`);
  const lower = addr.toLowerCase();
  return {
    ...meta,
    address: lower,
    addrShort: shortHex(lower, 6, 4),
  };
});

export const CAP_DUMP_UPBIT_DEPOSITS: readonly UpbitDepositChannelSpec[] = [
  ['upbit_dep_62fe', '0x62fe065e4dd94a20af282378c133a4b158870a29', 'Upbit 充值通道 (本轮)'],
  ['upbit_dep_93e1', '0x93e13ed202013b30a3ffb8322f1b5ae2d4b6e215', 'Upbit 充值通道 #2'],
  ['upbit_dep_d712', '0xd7120c0a4106d74f50598c0d6d3d0d4f37bc1e54', 'Upbit 充值通道 #3'],
  ['upbit_dep_3a1c', '0x3a1c99b41e328b81d0c196941ca0a482dea4a443', 'Upbit 充值通道 #4'],
  ['upbit_dep_af40', '0xaf402e40f05f56bf83560245dcf71a5526f7df76', 'Upbit 充值通道 #5'],
  ['upbit_dep_7481', '0x74814de7d8d40c7a79c035cc53532bde4c43d667', 'Upbit 充值通道 #6'],
  ['upbit_dep_70d6', '0x70d6886daa59ed76ac3dfd85c1811896259af727', 'Upbit 充值通道 #7'],
  ['upbit_dep_9cfb', '0x9cfb9e8a02b45269b8b129a348befa5183992401', 'Upbit 充值通道 #8'],
].map(([key, address, label]) => ({
  key: key!,
  address: address!.toLowerCase(),
  label: `${label} ${shortHex(address!, 6, 4)}`,
  addrShort: shortHex(address!, 6, 4),
}));

const WALLET_BY_ADDR = new Map<string, TrackedCapDumpWalletSpec>(
  CAP_DUMP_TRACKED_WALLETS.map(w => [w.address, w]),
);

const WALLET_BY_KEY = new Map<string, TrackedCapDumpWalletSpec>(
  CAP_DUMP_TRACKED_WALLETS.map(w => [w.key, w]),
);

const UPBIT_DEPOSIT_BY_ADDR = new Map<string, UpbitDepositChannelSpec>(
  CAP_DUMP_UPBIT_DEPOSITS.map(d => [d.address, d]),
);

export function lookupTrackedWalletByAddress(addr: string): TrackedCapDumpWalletSpec | undefined {
  return WALLET_BY_ADDR.get(addr.trim().toLowerCase());
}

export function lookupTrackedWalletByKey(key: string): TrackedCapDumpWalletSpec | undefined {
  return WALLET_BY_KEY.get(key);
}

export function lookupUpbitDepositByAddress(addr: string): UpbitDepositChannelSpec | undefined {
  return UPBIT_DEPOSIT_BY_ADDR.get(addr.trim().toLowerCase());
}

/** 快速判断一笔 $CAP Transfer 是否与主力/Upbit/Bybit 监控相关（供区块时间回查优先排序）。 */
export function isCapDumpRelevantPair(fromAddr: string, toAddr: string): boolean {
  const from = fromAddr.trim().toLowerCase();
  const to = toAddr.trim().toLowerCase();
  if (from === to) return false;
  const srcWallet = WALLET_BY_ADDR.get(from);
  const dstWallet = WALLET_BY_ADDR.get(to);
  if (srcWallet && srcWallet.key !== 'upbit_hot') return true;
  if (UPBIT_DEPOSIT_BY_ADDR.has(to) && from !== CAP_DUMP_UPBIT_HOT_ADDRESS && from !== CAP_DUMP_UPBIT_COLD_ADDRESS) return true;
  if (to === CAP_DUMP_UPBIT_HOT_ADDRESS && from !== CAP_DUMP_UPBIT_COLD_ADDRESS) return true;
  if (from === CAP_DUMP_UPBIT_HOT_ADDRESS && to !== CAP_DUMP_UPBIT_COLD_ADDRESS) return true;
  if (from === CAP_DUMP_BYBIT_HOT_ADDRESS && Boolean(dstWallet && dstWallet.group === 'core')) return true;
  return false;
}

/** 16 位确定性地址指纹（不含 42 位原地址，安全用于 SQLite 两跳候选匹配与通道去重）。 */
export function capDumpAddressTag(addr: string): string {
  return createHash('sha256').update(addr.trim().toLowerCase()).digest('hex').slice(0, 16);
}

/** 紧凑事件指纹（b<block>:i<logIndex>:<txHash前12位sha256>，不含 64 位哈希，安全落盘 SQLite 去重）。 */
export function capDumpEventFingerprint(blockNumber: number, logIndex: number, txHash: string): string {
  const h = createHash('sha256').update(txHash.trim().toLowerCase()).digest('hex').slice(0, 12);
  return `b${blockNumber}:i${logIndex}:${h}`;
}

export function describeCapCounterparty(addr: string): { key: string | null; label: string; addrShort: string } {
  const lower = addr.trim().toLowerCase();
  const addrShort = shortHex(lower, 6, 4);
  const w = WALLET_BY_ADDR.get(lower);
  if (w) return { key: w.key, label: `${w.roleLabel} (${w.addrShort})`, addrShort: w.addrShort };
  const dep = UPBIT_DEPOSIT_BY_ADDR.get(lower);
  if (dep) return { key: dep.key, label: dep.label, addrShort: dep.addrShort };
  if (lower === CAP_DUMP_UPBIT_COLD_ADDRESS) return { key: 'upbit_cold', label: `Upbit 冷钱包 (${addrShort})`, addrShort };
  if (lower === CAP_DUMP_BYBIT_HOT_ADDRESS) return { key: 'bybit_hot', label: `Bybit 热钱包 (${addrShort})`, addrShort };
  if (CAP_DUMP_BYBIT_STAGING_DEPOSITS.has(lower)) return { key: 'bybit_deposit', label: `Bybit 充值通道 (${addrShort})`, addrShort };
  return { key: null, label: `外部地址 ${addrShort}`, addrShort };
}

/** 原始链上 $CAP Transfer 事件（仅服务端内部流转，绝不暴露给视图或落盘 SQLite）。 */
export interface RawCapTransferLogEvent {
  blockHash?: string;
  blockTimestamp?: number;
  blockNumber: number;
  logIndex: number;
  txHash: string;
  from: string;
  to: string;
  amountCapRaw: bigint;
  amountCap: number;
}

export interface CapTransferScanResult {
  events: RawCapTransferLogEvent[];
  scannedFromBlock: number;
  scannedToBlock: number;
  truncated: boolean;
  droppedBlocks: number;
  endpointLabel: string;
}

/** 在服务端边界把原始 $CAP Transfer 日志脱敏为仅含角色/短地址/指纹的信号列表（剔除无关散户小额噪声）。 */
export function sanitizeCapTransferLogs(events: readonly RawCapTransferLogEvent[]): SanitizedCapTransferSignal[] {
  const out: SanitizedCapTransferSignal[] = [];
  for (const ev of events) {
    if (!ev.txHash || ev.amountCap <= 0) continue;
    const from = ev.from.trim().toLowerCase();
    const to = ev.to.trim().toLowerCase();
    if (!isCapDumpRelevantPair(from, to)) continue;

    const srcWallet = WALLET_BY_ADDR.get(from);
    const dstWallet = WALLET_BY_ADDR.get(to);
    const srcUpbitDep = UPBIT_DEPOSIT_BY_ADDR.get(from);
    const dstUpbitDep = UPBIT_DEPOSIT_BY_ADDR.get(to);

    const srcDesc = describeCapCounterparty(from);
    const dstDesc = describeCapCounterparty(to);
    out.push({
      eventId: capDumpEventFingerprint(ev.blockNumber, ev.logIndex, ev.txHash),
      blockNumber: ev.blockNumber,
      logIndex: ev.logIndex,
      at: typeof ev.blockTimestamp === 'number' && Number.isFinite(ev.blockTimestamp) ? ev.blockTimestamp : null,
      amountCap: ev.amountCap,
      txShort: shortHex(ev.txHash, 6, 4),
      srcKey: srcDesc.key,
      srcGroup: srcWallet?.group ?? null,
      srcLabel: srcDesc.label,
      srcTag: capDumpAddressTag(from),
      srcShort: srcDesc.addrShort,
      srcIsSafe: from === CAP_DUMP_SAFE_ADDRESS,
      srcIsTrackedOutflowSource: Boolean(srcWallet && srcWallet.key !== 'upbit_hot'),
      srcIsBybitHot: from === CAP_DUMP_BYBIT_HOT_ADDRESS,
      srcIsUpbitHot: from === CAP_DUMP_UPBIT_HOT_ADDRESS,
      srcIsUpbitCold: from === CAP_DUMP_UPBIT_COLD_ADDRESS,
      srcIsKnownUpbitDeposit: Boolean(srcUpbitDep),
      dstKey: dstDesc.key,
      dstGroup: dstWallet?.group ?? null,
      dstLabel: dstDesc.label,
      dstTag: capDumpAddressTag(to),
      dstShort: dstDesc.addrShort,
      dstIsKnownUpbitDeposit: Boolean(dstUpbitDep),
      dstIsUpbitHot: to === CAP_DUMP_UPBIT_HOT_ADDRESS,
      dstIsUpbitCold: to === CAP_DUMP_UPBIT_COLD_ADDRESS,
      dstIsBybitStaging: CAP_DUMP_BYBIT_STAGING_DEPOSITS.has(to),
      dstIsCoreWallet: Boolean(dstWallet && dstWallet.group === 'core'),
    });
  }
  return out;
}
