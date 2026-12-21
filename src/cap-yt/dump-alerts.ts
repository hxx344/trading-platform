// Cap 主力充币 Upbit 进度账本、两跳通道发现、休眠仓 Gas 监控与盘面异动告警评估模块（零 node:*、零 42 位地址）。
// 由 alerts.ts 组合调用，与现有 Cap YT 告警共用 cap_yt_alert_state 持久化与飞书 Card 2.0 聚合通道。
import {
  CAP_YT_LOG_CHUNK_BLOCKS,
  CAP_YT_LOG_MAX_CHUNKS_PER_POLL,
  CAP_YT_LOG_OVERLAP_BLOCKS,
} from './contracts.ts';
import {
  buildCapDumpInventorySummary,
  CAP_DUMP_BASELINE,
  CAP_DUMP_ETH_GAS_READY_MIN,
  CAP_DUMP_ETH_GAS_REARM_MAX,
  CAP_DUMP_ETH_GAS_TRIGGER_MIN,
  CAP_DUMP_HISTORICAL_WAVES,
  CAP_DUMP_MAX_CATCHUP_BLOCKS,
  CAP_DUMP_WALLET_META,
  emptyUpbitMarketView,
  type CapDumpFlowEventView,
  type CapDumpScanBatch,
  type CapDumpScanState,
  type CapDumpScanStatusView,
  type CapDumpUpbitMarketView,
  type CapDumpWalletView,
  type CapYtDumpMonitorView,
  type OnchainDumpWalletRead,
  type SanitizedCapTransferSignal,
} from './dump-model.ts';
import type { CapYtSnapshotView } from './model.ts';

export const META_CAP_DUMP_CURSOR = 'meta:cap_dump_cursor';
export const META_CAP_DUMP_ETH_GAS = 'meta:cap_dump_eth_gas';
export const META_CAP_DUMP_MARKET_WINDOW = 'meta:cap_dump_market_window';

const CAP_DUMP_POLL_MAX_SPAN = CAP_YT_LOG_CHUNK_BLOCKS * CAP_YT_LOG_MAX_CHUNKS_PER_POLL;
const MAX_REPORTED_EVENT_IDS = 500;
const MAX_RECENT_EVENTS = 40;
const MAX_SPLIT_WINDOW_ENTRIES = 200;
const MAX_PENDING_HOPS = 100;
const MAX_DISCOVERED_CHANNELS = 64;
const SPLIT_WINDOW_MS = 60 * 60_000;
const TWO_HOP_TTL_MS = 24 * 3_600_000;
const BID2_WINDOW_MS = 15 * 60_000;
const PRICE_WINDOW_MS = 30 * 60_000;
const MAX_MARKET_SAMPLES = 120;
const BID2_MIN_PEAK_USD = 20_000;
const SIDEWAYS_MAX_RANGE_PCT = 4;
const SIDEWAYS_MIN_SAMPLES = 5;
const SIDEWAYS_MIN_SPAN_MS = 10 * 60_000;
const PUMP_MIN_RISE_PCT = 3;
const PUMP_MIN_SAMPLES = 3;
const PUMP_MIN_SPAN_MS = 5 * 60_000;
const PUMP_MIN_UPBIT_VOL_USD = 2_000_000;
const MAJOR_FUNDING_VENUES = new Set(['binance', 'bybit', 'okx', 'bitget']);
const SAFE_HEX_TAG_RE = /^[0-9a-f]{16}$/;
const SAFE_EVENT_ID_RE = /^b\d+:i\d+:[0-9a-f]{12}(?::\d+)?$/;
const FULL_HEX_RE = /0x[0-9a-fA-F]{40,}/;
const MAX_PENDING_EVENT_ALERTS = 20;

export interface DumpSplitWindowEntry {
  eventId: string;
  at: number;
  srcKey: string;
  channelTag: string;
  amountCap: number;
}

export interface DumpPendingHopEntry {
  addrTag: string;
  addrShort: string;
  srcKey: string;
  srcLabel: string;
  amountCap: number;
  blockNumber: number;
  at: number;
  timeKnown?: boolean;
  txShort: string;
}

export interface CapDumpLedgerMeta {
  version: 1;
  lastBlock: number | null;
  minScanBlock: number | null;
  gapBlocks: number;
  ledgerComplete: boolean;
  depositedCap: number;
  depositTxCount: number;
  activeChannels: string[];
  discoveredChannels: string[];
  upbitHotExternalInCap: number;
  upbitHotExternalOutCap: number;
  bybitTrackedOutflowCap: number;
  reportedEventIds: string[];
  recentEvents: CapDumpFlowEventView[];
  splitWindow: DumpSplitWindowEntry[];
  splitWindowIncompleteUntil: number;
  pendingHops: DumpPendingHopEntry[];
  pendingEventAlerts: DumpEventAlertCandidate[];
}

export interface CapDumpEthGasWalletState {
  initialized: boolean;
  armed: boolean;
  lastEth: number | null;
  lastAlertAt: number | null;
}

export interface CapDumpEthGasMeta {
  version: 1;
  wallets: Record<string, CapDumpEthGasWalletState>;
}

export interface CapDumpMarketWindowMeta {
  version: 1;
  bid2Samples: Array<{ at: number; bid2Usd: number }>;
  priceSamples: Array<{ at: number; priceUsd: number }>;
}

export interface DumpAlertThresholdConfig {
  enabled: boolean;
  dumpUpbitDepositTxMinCap: number | null;
  dumpUpbitRoundTotalMinCap: number | null;
  dumpSafeOutflowMinCap: number | null;
  dumpEthGasFundedEnabled: boolean;
  dumpMultiWalletSplitMin: number | null;
  dumpUpbitBidWallMinUsd: number | null;
  dumpUpbitBidWallDropPct: number | null;
  dumpHighFundingAnnPct: number | null;
  dumpNegativePremiumPct: number | null;
  cooldownMinutes: number;
  hysteresisPct: number;
}

export interface DumpEventAlertCandidate {
  kind: 'dump_upbit_deposit_tx' | 'dump_safe_outflow';
  eventId: string;
  amountCap: number;
  threshold: number;
  blockNumber: number;
  at: number;
  srcLabel: string;
  dstLabel: string;
  txShort: string;
  viaTwoHop?: boolean;
}

export interface DumpEthGasAlertCandidate {
  walletKey: string;
  roleLabel: string;
  addrShort: string;
  capBalance: number | null;
  ethBalance: number;
  at: number;
}

export interface DumpThresholdCheck {
  ruleKey: string;
  kind:
    | 'dump_upbit_round_total'
    | 'dump_multi_wallet_split'
    | 'dump_upbit_bid_wall_drop'
    | 'dump_high_positive_funding'
    | 'dump_pump_negative_premium';
  direction: 'gte' | 'lte';
  value: number | null;
  threshold: number;
  rearmValue: number | null;
  title: string;
  summary: string;
  recoveryTitle: string;
  recoverySummary: string;
  metrics: Array<{ label: string; value: string; color?: 'red' | 'orange' | 'green' | 'blue' | 'grey' | 'default'; sub?: string | null }>;
  detail?: string | null;
  sourceAvailable?: boolean;
  evidenceComplete?: boolean;
}

function roundD(value: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function fmtCap(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  return Math.round(value).toLocaleString('en-US');
}

function fmtUsdShort(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '--';
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `$${(value / 1_000).toFixed(1)}K`;
  return `$${Math.round(value).toLocaleString('en-US')}`;
}

export function defaultCapDumpLedger(): CapDumpLedgerMeta {
  return {
    version: 1,
    lastBlock: null,
    minScanBlock: null,
    gapBlocks: 0,
    ledgerComplete: true,
    depositedCap: CAP_DUMP_BASELINE.anchorDepositedCap,
    depositTxCount: CAP_DUMP_BASELINE.anchorDepositTxCount,
    activeChannels: [...CAP_DUMP_BASELINE.anchorActiveChannels],
    discoveredChannels: [],
    upbitHotExternalInCap: CAP_DUMP_BASELINE.anchorUpbitHotExternalInCap,
    upbitHotExternalOutCap: CAP_DUMP_BASELINE.anchorUpbitHotExternalOutCap,
    bybitTrackedOutflowCap: CAP_DUMP_BASELINE.anchorBybitTrackedOutflowCap,
    reportedEventIds: [],
    recentEvents: [],
    splitWindow: [],
    splitWindowIncompleteUntil: 0,
    pendingHops: [],
    pendingEventAlerts: [],
  };
}

function safeShortString(val: unknown, maxLen = 80): string {
  if (typeof val !== 'string') return '';
  const cleaned = val.trim();
  if (!cleaned || FULL_HEX_RE.test(cleaned)) return '';
  return cleaned.slice(0, maxLen);
}

export function parseCapDumpLedgerMeta(raw: string | null | undefined): CapDumpLedgerMeta {
  const base = defaultCapDumpLedger();
  if (!raw) return base;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return base;
    const lastBlock = typeof obj.lastBlock === 'number' && Number.isSafeInteger(obj.lastBlock) && obj.lastBlock > 0 ? obj.lastBlock : null;
    const minScanBlock = typeof obj.minScanBlock === 'number' && Number.isSafeInteger(obj.minScanBlock) && obj.minScanBlock > 0 ? obj.minScanBlock : null;
    const gapBlocks = typeof obj.gapBlocks === 'number' && Number.isSafeInteger(obj.gapBlocks) && obj.gapBlocks >= 0 ? obj.gapBlocks : 0;
    const ledgerComplete = typeof obj.ledgerComplete === 'boolean' ? (obj.ledgerComplete && gapBlocks === 0) : gapBlocks === 0;
    const depositedCap = typeof obj.depositedCap === 'number' && Number.isFinite(obj.depositedCap) && obj.depositedCap >= 0 ? obj.depositedCap : base.depositedCap;
    const depositTxCount = typeof obj.depositTxCount === 'number' && Number.isSafeInteger(obj.depositTxCount) && obj.depositTxCount >= 0 ? obj.depositTxCount : base.depositTxCount;
    const activeChannels = Array.isArray(obj.activeChannels)
      ? [...new Set(obj.activeChannels.filter((c): c is string => typeof c === 'string' && c.length > 0 && c.length <= 40 && !FULL_HEX_RE.test(c)))].slice(0, 64)
      : base.activeChannels;
    const discoveredChannels = Array.isArray(obj.discoveredChannels)
      ? [...new Set(obj.discoveredChannels.filter((c): c is string => typeof c === 'string' && SAFE_HEX_TAG_RE.test(c)))].slice(0, MAX_DISCOVERED_CHANNELS)
      : [];
    const upbitHotExternalInCap = typeof obj.upbitHotExternalInCap === 'number' && Number.isFinite(obj.upbitHotExternalInCap) && obj.upbitHotExternalInCap >= 0
      ? obj.upbitHotExternalInCap : base.upbitHotExternalInCap;
    const upbitHotExternalOutCap = typeof obj.upbitHotExternalOutCap === 'number' && Number.isFinite(obj.upbitHotExternalOutCap) && obj.upbitHotExternalOutCap >= 0
      ? obj.upbitHotExternalOutCap : base.upbitHotExternalOutCap;
    const bybitTrackedOutflowCap = typeof obj.bybitTrackedOutflowCap === 'number' && Number.isFinite(obj.bybitTrackedOutflowCap) && obj.bybitTrackedOutflowCap >= 0
      ? obj.bybitTrackedOutflowCap : base.bybitTrackedOutflowCap;
    const reportedEventIds = Array.isArray(obj.reportedEventIds)
      ? [...new Set(obj.reportedEventIds.filter((id): id is string => typeof id === 'string' && SAFE_EVENT_ID_RE.test(id)))].slice(-MAX_REPORTED_EVENT_IDS)
      : [];
    const recentEvents: CapDumpFlowEventView[] = [];
    if (Array.isArray(obj.recentEvents)) {
      for (const item of obj.recentEvents) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const r = item as Record<string, unknown>;
        const eventId = typeof r.eventId === 'string' && SAFE_EVENT_ID_RE.test(r.eventId) ? r.eventId : null;
        const kind = r.kind;
        if (!eventId || (kind !== 'upbit_deposit' && kind !== 'safe_outflow' && kind !== 'bybit_to_cluster' && kind !== 'upbit_hot_in' && kind !== 'upbit_hot_out')) continue;
        const blockNumber = typeof r.blockNumber === 'number' && Number.isSafeInteger(r.blockNumber) && r.blockNumber > 0 ? r.blockNumber : null;
        const amountCap = typeof r.amountCap === 'number' && Number.isFinite(r.amountCap) && r.amountCap > 0 ? r.amountCap : null;
        const srcLabel = safeShortString(r.srcLabel, 64);
        const dstLabel = safeShortString(r.dstLabel, 64);
        const txShort = safeShortString(r.txShort, 20);
        if (blockNumber === null || amountCap === null || !srcLabel || !dstLabel || !txShort) continue;
        recentEvents.push({
          eventId,
          kind,
          blockNumber,
          at: typeof r.at === 'number' && Number.isFinite(r.at) && r.at > 0 ? r.at : null,
          amountCap,
          amountUsd: typeof r.amountUsd === 'number' && Number.isFinite(r.amountUsd) ? r.amountUsd : null,
          srcKey: typeof r.srcKey === 'string' && !FULL_HEX_RE.test(r.srcKey) ? r.srcKey.slice(0, 32) : null,
          srcLabel,
          dstKey: typeof r.dstKey === 'string' && !FULL_HEX_RE.test(r.dstKey) ? r.dstKey.slice(0, 32) : null,
          dstLabel,
          dstChannelTag: typeof r.dstChannelTag === 'string' && !FULL_HEX_RE.test(r.dstChannelTag) ? r.dstChannelTag.slice(0, 32) : null,
          txShort,
          ...(r.viaTwoHop === true ? { viaTwoHop: true } : {}),
        });
      }
    }
    const splitWindow: DumpSplitWindowEntry[] = [];
    if (Array.isArray(obj.splitWindow)) {
      for (const item of obj.splitWindow) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const r = item as Record<string, unknown>;
        if (
          typeof r.eventId === 'string' && SAFE_EVENT_ID_RE.test(r.eventId)
          && typeof r.at === 'number' && Number.isFinite(r.at) && r.at > 0
          && typeof r.srcKey === 'string' && r.srcKey.length > 0 && !FULL_HEX_RE.test(r.srcKey)
          && typeof r.channelTag === 'string' && r.channelTag.length > 0 && !FULL_HEX_RE.test(r.channelTag)
          && typeof r.amountCap === 'number' && Number.isFinite(r.amountCap) && r.amountCap > 0
        ) {
          splitWindow.push({ eventId: r.eventId, at: r.at, srcKey: r.srcKey, channelTag: r.channelTag, amountCap: r.amountCap });
        }
      }
    }
    const pendingHops: DumpPendingHopEntry[] = [];
    if (Array.isArray(obj.pendingHops)) {
      for (const item of obj.pendingHops) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const r = item as Record<string, unknown>;
        const addrShort = safeShortString(r.addrShort, 20);
        const srcLabel = safeShortString(r.srcLabel, 64);
        const txShort = safeShortString(r.txShort, 20);
        if (
          typeof r.addrTag === 'string' && SAFE_HEX_TAG_RE.test(r.addrTag)
          && addrShort && srcLabel && txShort
          && typeof r.srcKey === 'string' && r.srcKey.length > 0 && !FULL_HEX_RE.test(r.srcKey)
          && typeof r.amountCap === 'number' && Number.isFinite(r.amountCap) && r.amountCap > 0
          && typeof r.blockNumber === 'number' && Number.isSafeInteger(r.blockNumber) && r.blockNumber > 0
          && typeof r.at === 'number' && Number.isFinite(r.at) && r.at > 0
        ) {
          pendingHops.push({
            addrTag: r.addrTag,
            addrShort,
            srcKey: r.srcKey,
            srcLabel,
            amountCap: r.amountCap,
            blockNumber: r.blockNumber,
            at: r.at,
            ...(r.timeKnown === false ? { timeKnown: false } : {}),
            txShort,
          });
        }
      }
    }
    const splitWindowIncompleteUntil = typeof obj.splitWindowIncompleteUntil === 'number'
      && Number.isFinite(obj.splitWindowIncompleteUntil)
      && obj.splitWindowIncompleteUntil >= 0
      ? obj.splitWindowIncompleteUntil
      : 0;
    const pendingEventAlerts: DumpEventAlertCandidate[] = [];
    if (Array.isArray(obj.pendingEventAlerts)) {
      for (const item of obj.pendingEventAlerts) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const r = item as Record<string, unknown>;
        const kind = r.kind;
        const eventId = typeof r.eventId === 'string' && SAFE_EVENT_ID_RE.test(r.eventId) ? r.eventId : null;
        const srcLabel = safeShortString(r.srcLabel, 64);
        const dstLabel = safeShortString(r.dstLabel, 64);
        const txShort = safeShortString(r.txShort, 20);
        if (
          (kind === 'dump_upbit_deposit_tx' || kind === 'dump_safe_outflow')
          && eventId && srcLabel && dstLabel && txShort
          && typeof r.amountCap === 'number' && Number.isFinite(r.amountCap) && r.amountCap > 0
          && typeof r.threshold === 'number' && Number.isFinite(r.threshold) && r.threshold > 0
          && typeof r.blockNumber === 'number' && Number.isSafeInteger(r.blockNumber) && r.blockNumber > 0
          && typeof r.at === 'number' && Number.isFinite(r.at) && r.at > 0
        ) {
          pendingEventAlerts.push({
            kind,
            eventId,
            amountCap: r.amountCap,
            threshold: r.threshold,
            blockNumber: r.blockNumber,
            at: r.at,
            srcLabel,
            dstLabel,
            txShort,
            ...(r.viaTwoHop === true ? { viaTwoHop: true } : {}),
          });
        }
      }
    }
    return {
      version: 1,
      lastBlock,
      minScanBlock,
      gapBlocks,
      ledgerComplete,
      depositedCap,
      depositTxCount,
      activeChannels: activeChannels.length > 0 ? activeChannels : base.activeChannels,
      discoveredChannels,
      upbitHotExternalInCap,
      upbitHotExternalOutCap,
      bybitTrackedOutflowCap,
      reportedEventIds,
      recentEvents: recentEvents.slice(0, MAX_RECENT_EVENTS),
      splitWindow: splitWindow.slice(-MAX_SPLIT_WINDOW_ENTRIES),
      splitWindowIncompleteUntil,
      pendingHops: pendingHops.slice(-MAX_PENDING_HOPS),
      pendingEventAlerts: pendingEventAlerts.slice(-MAX_PENDING_EVENT_ALERTS),
    };
  } catch {
    return base;
  }
}

export function parseCapDumpEthGasMeta(raw: string | null | undefined): CapDumpEthGasMeta {
  const wallets: Record<string, CapDumpEthGasWalletState> = {};
  if (!raw) return { version: 1, wallets };
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const map = obj && typeof obj.wallets === 'object' && obj.wallets && !Array.isArray(obj.wallets)
      ? (obj.wallets as Record<string, unknown>)
      : null;
    if (!map) return { version: 1, wallets };
    const knownKeys = new Set(CAP_DUMP_WALLET_META.map(w => w.key));
    for (const [k, v] of Object.entries(map)) {
      if (!knownKeys.has(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
      const r = v as Record<string, unknown>;
      wallets[k] = {
        initialized: r.initialized === true,
        armed: r.armed !== false,
        lastEth: typeof r.lastEth === 'number' && Number.isFinite(r.lastEth) && r.lastEth >= 0 ? r.lastEth : null,
        lastAlertAt: typeof r.lastAlertAt === 'number' && Number.isFinite(r.lastAlertAt) && r.lastAlertAt > 0 ? r.lastAlertAt : null,
      };
    }
  } catch { /* ignore */ }
  return { version: 1, wallets };
}

export function parseCapDumpMarketWindowMeta(raw: string | null | undefined): CapDumpMarketWindowMeta {
  const bid2Samples: Array<{ at: number; bid2Usd: number }> = [];
  const priceSamples: Array<{ at: number; priceUsd: number }> = [];
  if (!raw) return { version: 1, bid2Samples, priceSamples };
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (Array.isArray(obj?.bid2Samples)) {
      for (const s of obj.bid2Samples) {
        if (s && typeof s === 'object' && typeof (s as Record<string, unknown>).at === 'number' && typeof (s as Record<string, unknown>).bid2Usd === 'number') {
          const at = (s as Record<string, unknown>).at as number;
          const bid2Usd = (s as Record<string, unknown>).bid2Usd as number;
          if (Number.isFinite(at) && at > 0 && Number.isFinite(bid2Usd) && bid2Usd >= 0) bid2Samples.push({ at, bid2Usd });
        }
      }
    }
    if (Array.isArray(obj?.priceSamples)) {
      for (const s of obj.priceSamples) {
        if (s && typeof s === 'object' && typeof (s as Record<string, unknown>).at === 'number' && typeof (s as Record<string, unknown>).priceUsd === 'number') {
          const at = (s as Record<string, unknown>).at as number;
          const priceUsd = (s as Record<string, unknown>).priceUsd as number;
          if (Number.isFinite(at) && at > 0 && Number.isFinite(priceUsd) && priceUsd > 0) priceSamples.push({ at, priceUsd });
        }
      }
    }
  } catch { /* ignore */ }
  return {
    version: 1,
    bid2Samples: bid2Samples.slice(-MAX_MARKET_SAMPLES),
    priceSamples: priceSamples.slice(-MAX_MARKET_SAMPLES),
  };
}

export interface CapDumpTracker {
  restore(cursorRaw: string | null | undefined, gasRaw: string | null | undefined, marketRaw: string | null | undefined): void;
  serializeCursor(): string;
  serializeEthGas(): string;
  serializeMarketWindow(): string;
  nextScanRange(currentBlock: number, at: number, epoch: number): { fromBlock: number; toBlock: number; epoch: number } | null;
  recordScanResult(
    batch: CapDumpScanBatch,
    cfg: DumpAlertThresholdConfig,
    at: number,
  ): {
    cursorDirty: boolean;
    eventAlerts: DumpEventAlertCandidate[];
    thresholdChecks: DumpThresholdCheck[];
  };
  recordScanFailure(error: string, at: number): void;
  syncOnchainWallets(reads: readonly OnchainDumpWalletRead[] | undefined, rpcOk: boolean): void;
  evaluateEthGas(
    rpcOk: boolean,
    cfg: DumpAlertThresholdConfig,
    at: number,
  ): {
    gasDirty: boolean;
    gasAlerts: DumpEthGasAlertCandidate[];
  };
  markEthGasAlertSettled(walletKey: string, deliveredOk: boolean, at: number): boolean;
  evaluateMarket(
    snapshot: CapYtSnapshotView,
    cfg: DumpAlertThresholdConfig,
    at: number,
  ): {
    marketDirty: boolean;
    thresholdChecks: DumpThresholdCheck[];
  };
  scanStatus(headBlock: number | null): CapDumpScanStatusView;
  buildView(params: {
    upbit: CapDumpUpbitMarketView;
    headBlock: number | null;
    refPriceUsd: number | null;
    priceOk: boolean;
  }): CapYtDumpMonitorView;
  depositedCap(): number;
  getPendingEventAlerts(): readonly DumpEventAlertCandidate[];
  setPendingEventAlerts(items: readonly DumpEventAlertCandidate[]): void;
}

export function createCapDumpTracker(): CapDumpTracker {
  let ledger = defaultCapDumpLedger();
  let seenEventIds = new Set<string>(ledger.reportedEventIds);
  let activeChannelSet = new Set<string>(ledger.activeChannels);
  let discoveredChannelSet = new Set<string>(ledger.discoveredChannels);

  let gasMeta: CapDumpEthGasMeta = { version: 1, wallets: {} };
  let marketMeta: CapDumpMarketWindowMeta = { version: 1, bid2Samples: [], priceSamples: [] };

  const walletBalances = new Map<string, { capBalance: number | null; ethBalance: number | null }>();
  let scanState: CapDumpScanState = 'idle';
  let lastScanAt: number | null = null;
  let lastError: string | null = null;
  let lastHeadBlock: number | null = null;
  let pendingGapJump = 0;

  function syncSetsFromLedger(): void {
    seenEventIds = new Set(ledger.reportedEventIds);
    activeChannelSet = new Set(ledger.activeChannels);
    discoveredChannelSet = new Set(ledger.discoveredChannels);
  }

  function pushSeenEvent(eventId: string): void {
    if (seenEventIds.has(eventId)) return;
    seenEventIds.add(eventId);
    ledger.reportedEventIds.push(eventId);
    if (ledger.reportedEventIds.length > MAX_REPORTED_EVENT_IDS) {
      const removed = ledger.reportedEventIds.splice(0, ledger.reportedEventIds.length - MAX_REPORTED_EVENT_IDS);
      for (const old of removed) seenEventIds.delete(old);
    }
  }

  function pushRecentEvent(ev: CapDumpFlowEventView): void {
    if (ledger.recentEvents.some(existing => existing.eventId === ev.eventId && existing.kind === ev.kind)) return;
    ledger.recentEvents.unshift(ev);
    if (ledger.recentEvents.length > MAX_RECENT_EVENTS) {
      ledger.recentEvents.length = MAX_RECENT_EVENTS;
    }
  }

  function pruneWindows(at: number): void {
    const splitCutoff = at - SPLIT_WINDOW_MS;
    ledger.splitWindow = ledger.splitWindow.filter(e => e.at >= splitCutoff).slice(-MAX_SPLIT_WINDOW_ENTRIES);
    const hopCutoff = at - TWO_HOP_TTL_MS;
    ledger.pendingHops = ledger.pendingHops.filter(h => h.at >= hopCutoff).slice(-MAX_PENDING_HOPS);
  }

  return {
    restore(cursorRaw, gasRaw, marketRaw) {
      ledger = parseCapDumpLedgerMeta(cursorRaw);
      syncSetsFromLedger();
      gasMeta = parseCapDumpEthGasMeta(gasRaw);
      marketMeta = parseCapDumpMarketWindowMeta(marketRaw);
      if (ledger.gapBlocks > 0) scanState = 'gap_detected';
      else if (ledger.lastBlock !== null) scanState = 'live';
      else scanState = 'idle';
    },
    serializeCursor() {
      ledger.activeChannels = [...activeChannelSet];
      ledger.discoveredChannels = [...discoveredChannelSet].slice(-MAX_DISCOVERED_CHANNELS);
      return JSON.stringify(ledger);
    },
    serializeEthGas() {
      return JSON.stringify(gasMeta);
    },
    serializeMarketWindow() {
      return JSON.stringify(marketMeta);
    },
    nextScanRange(currentBlock, _at, epoch) {
      if (!Number.isSafeInteger(currentBlock) || currentBlock <= 0) return null;
      lastHeadBlock = currentBlock;
      pendingGapJump = 0;

      if (ledger.lastBlock === null) {
        if (currentBlock < CAP_DUMP_BASELINE.anchorBlock) {
          // 测试或模拟环境区块号小于主网锚点：直接锚定在当前区块，从下一轮增量扫描。
          ledger.lastBlock = currentBlock;
          ledger.minScanBlock = currentBlock + 1;
          scanState = 'live';
          return null;
        }
        ledger.lastBlock = CAP_DUMP_BASELINE.anchorBlock;
        ledger.minScanBlock = CAP_DUMP_BASELINE.anchorBlock + 1;
        if (currentBlock <= ledger.lastBlock) {
          scanState = 'live';
          return null;
        }
      }

      if (currentBlock <= ledger.lastBlock) {
        scanState = ledger.gapBlocks > 0 ? 'gap_detected' : 'live';
        return null;
      }

      const behind = currentBlock - ledger.lastBlock;
      if (behind > CAP_DUMP_MAX_CATCHUP_BLOCKS) {
        const jumpFrom = Math.max(1, currentBlock - CAP_DUMP_POLL_MAX_SPAN + 1);
        pendingGapJump = Math.max(0, jumpFrom - (ledger.lastBlock + 1));
        return { fromBlock: jumpFrom, toBlock: currentBlock, epoch };
      }

      const minBlock = ledger.minScanBlock ?? (ledger.lastBlock + 1);
      const overlapStart = Math.max(1, ledger.lastBlock - CAP_YT_LOG_OVERLAP_BLOCKS + 1);
      const fromBlock = Math.max(minBlock, overlapStart);
      const toBlock = Math.min(currentBlock, fromBlock + CAP_DUMP_POLL_MAX_SPAN - 1);
      if (fromBlock > toBlock) return null;
      return { fromBlock, toBlock, epoch };
    },
    recordScanResult(batch, cfg, at) {
      lastScanAt = at;
      lastHeadBlock = batch.headBlock;
      lastError = null;
      pruneWindows(at);

      const eventAlerts: DumpEventAlertCandidate[] = [];
      const ordered = [...batch.signals].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);

      for (const s of ordered) {
        if (seenEventIds.has(s.eventId)) continue;
        pushSeenEvent(s.eventId);
        const hasValidBlockTime = s.at !== null && Number.isFinite(s.at) && s.at > 0 && s.at <= at + 60_000;
        const eventAt: number | null = hasValidBlockTime ? s.at : null;
        const alertAt = eventAt ?? at;

        let recordedAsUpbitDeposit = false;

        // 1. 追踪钱包充入已知/已发现 Upbit 充值通道，或任意外部新地址直接充入主力已知专属 Upbit 充值通道（排除 Upbit 冷热钱包内部调度）
        const isDirectKnownChannel = s.dstIsKnownUpbitDeposit && !s.srcIsUpbitHot && !s.srcIsUpbitCold;
        const isTrackedToChannel = s.srcIsTrackedOutflowSource && (s.dstIsKnownUpbitDeposit || discoveredChannelSet.has(s.dstTag));
        if (isDirectKnownChannel || isTrackedToChannel) {
          recordedAsUpbitDeposit = true;
          const channelTag = s.dstKey ?? `hop:${s.dstTag}`;
          const dstLabel = s.dstIsKnownUpbitDeposit ? s.dstLabel : `Upbit 充值通道 (${s.dstShort})`;
          ledger.depositedCap = roundD(ledger.depositedCap + s.amountCap, 2);
          ledger.depositTxCount += 1;
          activeChannelSet.add(channelTag);
          pushRecentEvent({
            eventId: s.eventId,
            kind: 'upbit_deposit',
            blockNumber: s.blockNumber,
            at: eventAt,
            amountCap: s.amountCap,
            amountUsd: null,
            srcKey: s.srcKey,
            srcLabel: s.srcLabel,
            dstKey: s.dstKey,
            dstLabel,
            dstChannelTag: channelTag,
            txShort: s.txShort,
          });
          const splitSrcKey = s.srcKey ?? `ext:${s.srcTag}`;
          if (eventAt !== null) {
            ledger.splitWindow.push({ eventId: s.eventId, at: eventAt, srcKey: splitSrcKey, channelTag, amountCap: s.amountCap });
          } else {
            // 区块时间未知或异常时禁止按接收时刻入 60 分钟窗口，并标记 60 分钟缺口防止误恢复。
            ledger.splitWindowIncompleteUntil = Math.max(ledger.splitWindowIncompleteUntil, at + SPLIT_WINDOW_MS);
          }
          if (cfg.enabled && cfg.dumpUpbitDepositTxMinCap !== null && s.amountCap >= cfg.dumpUpbitDepositTxMinCap) {
            eventAlerts.push({
              kind: 'dump_upbit_deposit_tx',
              eventId: s.eventId,
              amountCap: s.amountCap,
              threshold: cfg.dumpUpbitDepositTxMinCap,
              blockNumber: s.blockNumber,
              at: alertAt,
              srcLabel: s.srcLabel,
              dstLabel,
              txShort: s.txShort,
            });
          }
        }

        // 2. 两跳候选登记：追踪钱包转出到未知中间地址（非 Upbit/Bybit/核心钱包）
        if (
          s.srcIsTrackedOutflowSource
          && !recordedAsUpbitDeposit
          && !s.dstIsUpbitHot
          && !s.dstIsUpbitCold
          && !s.dstIsBybitStaging
          && !s.dstIsCoreWallet
          && s.amountCap >= 50_000
          && s.srcKey
        ) {
          ledger.pendingHops.push({
            addrTag: s.dstTag,
            addrShort: s.dstShort,
            srcKey: s.srcKey,
            srcLabel: s.srcLabel,
            amountCap: s.amountCap,
            blockNumber: s.blockNumber,
            at: eventAt ?? at,
            ...(eventAt === null ? { timeKnown: false } : {}),
            txShort: s.txShort,
          });
          if (ledger.pendingHops.length > MAX_PENDING_HOPS) {
            ledger.pendingHops.splice(0, ledger.pendingHops.length - MAX_PENDING_HOPS);
          }
        }

        // 3. Upbit 热钱包外部转入（排除冷钱包调度），同时完成两跳新通道自动发现与 FIFO 归因
        if (s.dstIsUpbitHot && !s.srcIsUpbitCold) {
          ledger.upbitHotExternalInCap = roundD(ledger.upbitHotExternalInCap + s.amountCap, 2);
          let matchedTwoHop = false;
          if (!s.srcIsKnownUpbitDeposit) {
            const matchedIndices: number[] = [];
            for (let i = 0; i < ledger.pendingHops.length; i++) {
              const hop = ledger.pendingHops[i]!;
              if (hop.addrTag !== s.srcTag) continue;
              const withinWindow = eventAt !== null && hop.timeKnown !== false
                ? (eventAt - hop.at <= TWO_HOP_TTL_MS && eventAt >= hop.at - 60_000)
                : (s.blockNumber >= hop.blockNumber && s.blockNumber - hop.blockNumber <= CAP_DUMP_MAX_CATCHUP_BLOCKS);
              if (withinWindow) matchedIndices.push(i);
            }
            if (matchedIndices.length > 0) {
              matchedTwoHop = true;
              if (discoveredChannelSet.size < MAX_DISCOVERED_CHANNELS) {
                discoveredChannelSet.add(s.srcTag);
              }
              const channelTag = `hop:${s.srcTag}`;
              const channelLabel = `Upbit 新通道 (${s.srcShort})`;
              let remainingSweep = s.amountCap;
              const consumedIndices: number[] = [];
              let hopOrdinal = 0;
              for (const idx of matchedIndices) {
                if (remainingSweep <= 0) break;
                const hop = ledger.pendingHops[idx]!;
                const attributed = roundD(Math.min(hop.amountCap, remainingSweep), 2);
                if (attributed <= 0) continue;
                remainingSweep = roundD(remainingSweep - attributed, 2);
                const leftover = roundD(hop.amountCap - attributed, 2);
                if (leftover <= 0.005) {
                  consumedIndices.push(idx);
                } else {
                  hop.amountCap = leftover;
                }
                const subEventId = hopOrdinal === 0 ? s.eventId : `${s.eventId}:${hopOrdinal}`;
                hopOrdinal += 1;
                ledger.depositedCap = roundD(ledger.depositedCap + attributed, 2);
                ledger.depositTxCount += 1;
                activeChannelSet.add(channelTag);
                pushRecentEvent({
                  eventId: subEventId,
                  kind: 'upbit_deposit',
                  blockNumber: s.blockNumber,
                  at: eventAt,
                  amountCap: attributed,
                  amountUsd: null,
                  srcKey: hop.srcKey,
                  srcLabel: hop.srcLabel,
                  dstKey: null,
                  dstLabel: channelLabel,
                  dstChannelTag: channelTag,
                  txShort: s.txShort,
                  viaTwoHop: true,
                });
                if (eventAt !== null) {
                  ledger.splitWindow.push({ eventId: subEventId, at: eventAt, srcKey: hop.srcKey, channelTag, amountCap: attributed });
                } else {
                  ledger.splitWindowIncompleteUntil = Math.max(ledger.splitWindowIncompleteUntil, at + SPLIT_WINDOW_MS);
                }
                if (cfg.enabled && cfg.dumpUpbitDepositTxMinCap !== null && attributed >= cfg.dumpUpbitDepositTxMinCap) {
                  eventAlerts.push({
                    kind: 'dump_upbit_deposit_tx',
                    eventId: subEventId,
                    amountCap: attributed,
                    threshold: cfg.dumpUpbitDepositTxMinCap,
                    blockNumber: s.blockNumber,
                    at: alertAt,
                    srcLabel: hop.srcLabel,
                    dstLabel: channelLabel,
                    txShort: s.txShort,
                    viaTwoHop: true,
                  });
                }
              }
              for (let i = consumedIndices.length - 1; i >= 0; i--) {
                ledger.pendingHops.splice(consumedIndices[i]!, 1);
              }
            }
          }
          if (!matchedTwoHop && !s.srcIsKnownUpbitDeposit && !discoveredChannelSet.has(s.srcTag) && s.amountCap >= 100_000) {
            pushRecentEvent({
              eventId: s.eventId,
              kind: 'upbit_hot_in',
              blockNumber: s.blockNumber,
              at: eventAt,
              amountCap: s.amountCap,
              amountUsd: null,
              srcKey: s.srcKey,
              srcLabel: s.srcLabel,
              dstKey: 'upbit_hot',
              dstLabel: s.dstLabel,
              dstChannelTag: null,
              txShort: s.txShort,
            });
          }
        }

        // 4. Upbit 热钱包外部转出（排除转入冷钱包）
        if (s.srcIsUpbitHot && !s.dstIsUpbitCold) {
          ledger.upbitHotExternalOutCap = roundD(ledger.upbitHotExternalOutCap + s.amountCap, 2);
          if (s.amountCap >= 500_000) {
            pushRecentEvent({
              eventId: s.eventId,
              kind: 'upbit_hot_out',
              blockNumber: s.blockNumber,
              at: eventAt,
              amountCap: s.amountCap,
              amountUsd: null,
              srcKey: 'upbit_hot',
              srcLabel: s.srcLabel,
              dstKey: s.dstKey,
              dstLabel: s.dstLabel,
              dstChannelTag: null,
              txShort: s.txShort,
            });
          }
        }

        // 5. 主力 Safe 多签大额转出
        if (s.srcIsSafe) {
          if (!recordedAsUpbitDeposit && s.amountCap >= 100_000) {
            pushRecentEvent({
              eventId: s.eventId,
              kind: 'safe_outflow',
              blockNumber: s.blockNumber,
              at: eventAt,
              amountCap: s.amountCap,
              amountUsd: null,
              srcKey: 'safe_6b00',
              srcLabel: s.srcLabel,
              dstKey: s.dstKey,
              dstLabel: s.dstLabel,
              dstChannelTag: null,
              txShort: s.txShort,
            });
          }
          if (cfg.enabled && cfg.dumpSafeOutflowMinCap !== null && s.amountCap >= cfg.dumpSafeOutflowMinCap) {
            eventAlerts.push({
              kind: 'dump_safe_outflow',
              eventId: s.eventId,
              amountCap: s.amountCap,
              threshold: cfg.dumpSafeOutflowMinCap,
              blockNumber: s.blockNumber,
              at: alertAt,
              srcLabel: s.srcLabel,
              dstLabel: s.dstLabel,
              txShort: s.txShort,
            });
          }
        }

        // 6. Bybit 热钱包回流到主力核心钱包（用于扣减 Bybit 滞留估算）
        if (s.srcIsBybitHot && s.dstIsCoreWallet) {
          ledger.bybitTrackedOutflowCap = roundD(ledger.bybitTrackedOutflowCap + s.amountCap, 2);
          if (s.amountCap >= 100_000) {
            pushRecentEvent({
              eventId: s.eventId,
              kind: 'bybit_to_cluster',
              blockNumber: s.blockNumber,
              at: eventAt,
              amountCap: s.amountCap,
              amountUsd: null,
              srcKey: 'bybit_hot',
              srcLabel: s.srcLabel,
              dstKey: s.dstKey,
              dstLabel: s.dstLabel,
              dstChannelTag: null,
              txShort: s.txShort,
            });
          }
        }
      }

      if (pendingGapJump > 0) {
        ledger.gapBlocks += pendingGapJump;
        ledger.ledgerComplete = false;
        ledger.splitWindowIncompleteUntil = Math.max(ledger.splitWindowIncompleteUntil, at + SPLIT_WINDOW_MS);
        pendingGapJump = 0;
      }
      if (batch.droppedBlocks > 0) {
        ledger.gapBlocks += batch.droppedBlocks;
        ledger.ledgerComplete = false;
        ledger.splitWindowIncompleteUntil = Math.max(ledger.splitWindowIncompleteUntil, at + SPLIT_WINDOW_MS);
      }
      ledger.lastBlock = Math.max(ledger.lastBlock ?? 0, batch.scannedToBlock);
      if (ledger.minScanBlock === null) ledger.minScanBlock = batch.scannedFromBlock;

      const behind = Math.max(0, batch.headBlock - ledger.lastBlock);
      if (ledger.gapBlocks > 0) scanState = 'gap_detected';
      else if (behind > 2) scanState = 'catching_up';
      else scanState = 'live';

      pruneWindows(at);
      const thresholdChecks: DumpThresholdCheck[] = [];

      if (cfg.enabled) {
        // 本轮累计充币达标（单调指标，不设自动恢复，避免误报）
        if (cfg.dumpUpbitRoundTotalMinCap !== null) {
          const pctDec17 = roundD((ledger.depositedCap / CAP_DUMP_BASELINE.baselineDec17Cap) * 100, 1);
          const th = cfg.dumpUpbitRoundTotalMinCap;
          thresholdChecks.push({
            ruleKey: 'dump_upbit_round_total',
            kind: 'dump_upbit_round_total',
            direction: 'gte',
            value: ledger.depositedCap,
            threshold: th,
            rearmValue: null,
            title: '本轮累计充 Upbit 达标',
            summary: `本轮主力已累计向 Upbit 充入 ${fmtCap(ledger.depositedCap)} CAP（达 12/17 砸盘量的 ${pctDec17}%，阈值 ${fmtCap(th)} CAP），共 ${ledger.depositTxCount} 笔、${activeChannelSet.size} 条充值通道`,
            recoveryTitle: '本轮累计充 Upbit 回落',
            recoverySummary: `本轮累计充币 ${fmtCap(ledger.depositedCap)} CAP`,
            metrics: [
              { label: '本轮累计充 Upbit', value: `${fmtCap(ledger.depositedCap)} CAP`, color: 'red', sub: `达 12/17 砸盘量 ${pctDec17}% · 阈值 ${fmtCap(th)}` },
              { label: '活跃通道 / 笔数', value: `${activeChannelSet.size} 条 / ${ledger.depositTxCount} 笔`, sub: ledger.ledgerComplete ? '链上账本完整' : `含 ${ledger.gapBlocks} 块断层（下限）` },
            ],
            detail: `区块 #${ledger.lastBlock} · 全所 Upbit 热钱包净流入 ${fmtCap(ledger.upbitHotExternalInCap - ledger.upbitHotExternalOutCap)} CAP`,
            evidenceComplete: true,
          });
        }

        // 60 分钟多钱包并发分批充币（开砸核心前兆）
        if (cfg.dumpMultiWalletSplitMin !== null) {
          const distinctSrc = new Set(ledger.splitWindow.map(e => e.srcKey));
          const distinctCh = new Set(ledger.splitWindow.map(e => e.channelTag));
          const sum60m = ledger.splitWindow.reduce((acc, e) => acc + e.amountCap, 0);
          const th = cfg.dumpMultiWalletSplitMin;
          const activeCount = distinctCh.size >= 2 ? distinctSrc.size : 0;
          thresholdChecks.push({
            ruleKey: 'dump_multi_wallet_split',
            kind: 'dump_multi_wallet_split',
            direction: 'gte',
            value: activeCount,
            threshold: th,
            rearmValue: Math.max(0, th - 1),
            title: '多钱包并发分批充 Upbit（高危前兆）',
            summary: `近 60 分钟共 ${distinctSrc.size} 个追踪分仓向 ${distinctCh.size} 条 Upbit 通道并发充币 ${fmtCap(sum60m)} CAP（阈值 ${th} 钱包且 ≥2 通道）`,
            recoveryTitle: '60 分钟多钱包充币热度回落',
            recoverySummary: `近 60 分钟活跃充币钱包回落至 ${distinctSrc.size} 个（通道 ${distinctCh.size} 条）`,
            metrics: [
              { label: '60m 活跃分仓 / 通道', value: `${distinctSrc.size} 仓 / ${distinctCh.size} 通道`, color: 'red', sub: `触发门槛 ≥${th} 仓且 ≥2 通道` },
              { label: '60m 累计充币', value: `${fmtCap(sum60m)} CAP`, color: 'orange', sub: `共 ${ledger.splitWindow.length} 笔分批转入` },
            ],
            detail: '历史上 10/13 与 12/17 暴跌前均出现多钱包多通道并发充币，请立即关注 Upbit 盘口承接',
            evidenceComplete: (behind <= 2 && at > ledger.splitWindowIncompleteUntil) || activeCount >= th,
          });
        }
      }

      return { cursorDirty: true, eventAlerts, thresholdChecks };
    },
    recordScanFailure(error, at) {
      lastScanAt = at;
      lastError = error.slice(0, 180) || 'CAP 链上日志扫描失败';
      scanState = 'error';
      pendingGapJump = 0;
    },
    syncOnchainWallets(reads, rpcOk) {
      if (!rpcOk) {
        walletBalances.clear();
        return;
      }
      if (!reads) return;
      const readByKey = new Map(reads.map(r => [r.key, r]));
      for (const meta of CAP_DUMP_WALLET_META) {
        const read = readByKey.get(meta.key);
        walletBalances.set(meta.key, {
          capBalance: read ? read.capBalance : null,
          ethBalance: read ? read.ethBalance : null,
        });
      }
    },
    evaluateEthGas(rpcOk, cfg, at) {
      let gasDirty = false;
      const gasAlerts: DumpEthGasAlertCandidate[] = [];
      if (!rpcOk) return { gasDirty, gasAlerts };

      const cooldownMs = cfg.cooldownMinutes * 60_000;
      for (const meta of CAP_DUMP_WALLET_META) {
        if (!meta.watchEthGas) continue;
        const bal = walletBalances.get(meta.key);
        if (!bal || bal.ethBalance === null) continue;
        const state = gasMeta.wallets[meta.key];
        if (!state || !state.initialized) {
          // 首次有效链上读数静默建基线：已有 >=0.002 ETH 的仓位（如 0x6c40）置为 armed=false 不误报；0 ETH 休眠仓置为 armed=true 待机
          gasMeta.wallets[meta.key] = {
            initialized: true,
            armed: bal.ethBalance < CAP_DUMP_ETH_GAS_READY_MIN,
            lastEth: bal.ethBalance,
            lastAlertAt: null,
          };
          gasDirty = true;
          continue;
        }
        if (state.lastEth !== bal.ethBalance) {
          state.lastEth = bal.ethBalance;
          gasDirty = true;
        }
        if (state.armed && bal.ethBalance >= CAP_DUMP_ETH_GAS_TRIGGER_MIN) {
          const inCooldown = state.lastAlertAt !== null && at - state.lastAlertAt < cooldownMs;
          if (cfg.enabled && cfg.dumpEthGasFundedEnabled && !inCooldown) {
            gasAlerts.push({
              walletKey: meta.key,
              roleLabel: meta.roleLabel,
              addrShort: meta.addrShort,
              capBalance: bal.capBalance,
              ethBalance: bal.ethBalance,
              at,
            });
          }
        } else if (!state.armed && bal.ethBalance < CAP_DUMP_ETH_GAS_REARM_MAX) {
          state.armed = true;
          gasDirty = true;
        }
      }
      return { gasDirty, gasAlerts };
    },
    markEthGasAlertSettled(walletKey, deliveredOk, at) {
      if (!deliveredOk) return false;
      const st = gasMeta.wallets[walletKey];
      if (!st) return false;
      st.armed = false;
      st.lastAlertAt = at;
      return true;
    },
    evaluateMarket(snapshot, cfg, at) {
      let marketDirty = false;
      const thresholdChecks: DumpThresholdCheck[] = [];
      const upbit = snapshot.dump?.upbit;
      const upbitOk = Boolean(snapshot.sources.upbit?.ok && upbit?.ok);
      const priceOk = Boolean(snapshot.sources.price.ok);

      // 价格序列采用固定优先级（market.capPriceUsd 优先，失效才回落 Bybit）与真实源时间戳，避免 Upbit 离/上线导致跨所价差混拼。
      let samplePrice: number | null = null;
      let samplePriceAt: number | null = null;
      if (priceOk && snapshot.market.capPriceUsd !== null && Number.isFinite(snapshot.market.capPriceUsd) && snapshot.market.capPriceUsd > 0) {
        samplePrice = snapshot.market.capPriceUsd;
        samplePriceAt = snapshot.sources.price.at ?? at;
      } else {
        const bybitRow = snapshot.funding.find(
          row => row.venue.trim().toLowerCase() === 'bybit'
            && row.markPriceUsd !== null
            && Number.isFinite(row.markPriceUsd)
            && row.markPriceUsd > 0,
        );
        if (bybitRow && bybitRow.markPriceUsd !== null) {
          samplePrice = bybitRow.markPriceUsd;
          samplePriceAt = bybitRow.updatedAt ?? at;
        }
      }

      const bidCutoff = at - BID2_WINDOW_MS;
      const beforeBidLen = marketMeta.bid2Samples.length;
      marketMeta.bid2Samples = marketMeta.bid2Samples.filter(s => s.at >= bidCutoff && s.at <= at + 60_000);
      const rawUpbitAt = snapshot.sources.upbit?.at ?? at;
      const bidSampleAt = Number.isFinite(rawUpbitAt) && rawUpbitAt > 0 && rawUpbitAt <= at + 60_000 ? rawUpbitAt : at;
      if (upbitOk && upbit && upbit.bid2Complete && upbit.bid2Usd !== null && bidSampleAt >= bidCutoff) {
        const last = marketMeta.bid2Samples[marketMeta.bid2Samples.length - 1];
        if (!last || bidSampleAt > last.at) {
          marketMeta.bid2Samples.push({ at: bidSampleAt, bid2Usd: upbit.bid2Usd });
          if (marketMeta.bid2Samples.length > MAX_MARKET_SAMPLES) {
            marketMeta.bid2Samples.splice(0, marketMeta.bid2Samples.length - MAX_MARKET_SAMPLES);
          }
          marketDirty = true;
        }
      } else if (marketMeta.bid2Samples.length !== beforeBidLen) {
        marketDirty = true;
      }

      const priceCutoff = at - PRICE_WINDOW_MS;
      const beforePriceLen = marketMeta.priceSamples.length;
      marketMeta.priceSamples = marketMeta.priceSamples.filter(s => s.at >= priceCutoff && s.at <= at + 60_000);
      const validPriceAt = samplePriceAt !== null && Number.isFinite(samplePriceAt) && samplePriceAt > 0 && samplePriceAt <= at + 60_000
        ? samplePriceAt
        : null;
      if (samplePrice !== null && validPriceAt !== null && validPriceAt >= priceCutoff) {
        const last = marketMeta.priceSamples[marketMeta.priceSamples.length - 1];
        if (!last || validPriceAt > last.at) {
          marketMeta.priceSamples.push({ at: validPriceAt, priceUsd: samplePrice });
          if (marketMeta.priceSamples.length > MAX_MARKET_SAMPLES) {
            marketMeta.priceSamples.splice(0, marketMeta.priceSamples.length - MAX_MARKET_SAMPLES);
          }
          marketDirty = true;
        }
      } else if (marketMeta.priceSamples.length !== beforePriceLen) {
        marketDirty = true;
      }

      if (!cfg.enabled) return { marketDirty, thresholdChecks };
      const hyst = cfg.hysteresisPct;

      // 6. Upbit -2% 买盘深度告警（严格要求 bid2Complete === true，避免 30 档未覆盖到 -2% 误报撤单）
      if (upbitOk && upbit && upbit.bid2Complete && upbit.bid2Usd !== null) {
        const bid2Usd = upbit.bid2Usd;
        if (cfg.dumpUpbitBidWallMinUsd !== null) {
          const th = cfg.dumpUpbitBidWallMinUsd;
          const rearm = hyst > 0 ? th * (1 + Math.min(50, hyst) / 100) : th + 1;
          thresholdChecks.push({
            ruleKey: 'dump_upbit_bid_wall_min',
            kind: 'dump_upbit_bid_wall_drop',
            direction: 'lte',
            value: bid2Usd,
            threshold: th,
            rearmValue: rearm,
            title: 'Upbit -2% 买盘深度跌破下限',
            summary: `Upbit KRW-CAP -2% 买盘承接降至 ${fmtUsdShort(bid2Usd)}（≤ 下限 ${fmtUsdShort(th)}），现价 ${upbit.priceKrw ?? '--'} KRW（约 $${upbit.priceUsd?.toFixed(4) ?? '--'}）`,
            recoveryTitle: 'Upbit -2% 买盘深度回升',
            recoverySummary: `Upbit -2% 买盘承接回升至 ${fmtUsdShort(bid2Usd)}（高于下限 ${fmtUsdShort(th)}）`,
            metrics: [
              { label: 'Upbit -2% 买盘', value: fmtUsdShort(bid2Usd), color: 'red', sub: `下限阈值 ${fmtUsdShort(th)} · 完整 ${upbit.levels} 档` },
              { label: 'Upbit 溢价 / 24h量', value: `${upbit.premiumPct !== null ? `${upbit.premiumPct >= 0 ? '+' : ''}${upbit.premiumPct.toFixed(2)}%` : '--'}`, sub: `24h 成交 ${fmtUsdShort(upbit.volume24hUsd)}` },
            ],
            detail: `按 Upbit KRW-USDT (${upbit.krwUsdt ?? '--'}) 折算 · 盘口买卖差 ${upbit.spreadBps !== null ? `${upbit.spreadBps.toFixed(1)} bps` : '--'}`,
            sourceAvailable: true,
            evidenceComplete: true,
          });
        }
        if (cfg.dumpUpbitBidWallDropPct !== null && marketMeta.bid2Samples.length >= 2) {
          let peak15m = 0;
          for (const s of marketMeta.bid2Samples) if (s.bid2Usd > peak15m) peak15m = s.bid2Usd;
          const th = cfg.dumpUpbitBidWallDropPct;
          const rearm = Math.max(0, th - Math.max(5, hyst));
          // 15 分钟峰值滑出 $20k 以下时输出 0%，允许已激活的骤降规则恢复重武装（绝对低深度仍由 dump_upbit_bid_wall_min 独立覆盖）。
          const dropPct = peak15m >= BID2_MIN_PEAK_USD
            ? roundD(Math.max(0, ((peak15m - bid2Usd) / peak15m) * 100), 1)
            : 0;
          thresholdChecks.push({
            ruleKey: 'dump_upbit_bid_wall_drop',
            kind: 'dump_upbit_bid_wall_drop',
            direction: 'gte',
            value: dropPct,
            threshold: th,
            rearmValue: rearm,
            title: 'Upbit 买盘承接 15m 骤降（撤单预警）',
            summary: `Upbit -2% 买盘由 15 分钟峰值 ${fmtUsdShort(peak15m)} 骤降至 ${fmtUsdShort(bid2Usd)}（降幅 ${dropPct.toFixed(1)}% ≥ 阈值 ${th}%）`,
            recoveryTitle: 'Upbit 买盘深度骤降缓解',
            recoverySummary: `Upbit -2% 买盘恢复至 ${fmtUsdShort(bid2Usd)}（较 15m 峰值降幅 ${dropPct.toFixed(1)}%）`,
            metrics: [
              { label: '15m 买盘降幅', value: `-${dropPct.toFixed(1)}%`, color: 'red', sub: `阈值 ≥${th}%` },
              { label: '峰值 → 当前', value: `${fmtUsdShort(peak15m)} → ${fmtUsdShort(bid2Usd)}`, color: 'orange', sub: `Upbit 现价 ${upbit.priceKrw ?? '--'} KRW` },
            ],
            detail: '做市托单快速撤离常发生在集中出货前夕，请结合充币进度与跨所溢价判断',
            sourceAvailable: true,
            evidenceComplete: true,
          });
        }
      }

      // 7. 横盘高正资金费率（≥3 家主流永续所高正费率 + 30m 振幅 ≤4%）
      if (cfg.dumpHighFundingAnnPct !== null && snapshot.sources.funding.ok && priceOk) {
        const th = cfg.dumpHighFundingAnnPct;
        const majorRates: number[] = [];
        const hotLabels: string[] = [];
        for (const row of snapshot.funding) {
          const key = row.venue.trim().toLowerCase();
          if (!MAJOR_FUNDING_VENUES.has(key) || row.fundingAnnualizedPct === null) continue;
          majorRates.push(row.fundingAnnualizedPct);
          if (row.fundingAnnualizedPct >= th) {
            hotLabels.push(`${row.venue} +${row.fundingAnnualizedPct.toFixed(1)}%`);
          }
        }
        const samples = marketMeta.priceSamples;
        const spanMs = samples.length >= 2 ? samples[samples.length - 1]!.at - samples[0]!.at : 0;
        const coverageOk = samples.length >= SIDEWAYS_MIN_SAMPLES && spanMs >= SIDEWAYS_MIN_SPAN_MS;
        let rangePct = 0;
        if (samples.length >= 2) {
          let minP = Infinity;
          let maxP = 0;
          for (const s of samples) {
            if (s.priceUsd < minP) minP = s.priceUsd;
            if (s.priceUsd > maxP) maxP = s.priceUsd;
          }
          rangePct = minP > 0 ? roundD(((maxP - minP) / minP) * 100, 2) : 999;
        }
        const isSideways = coverageOk && rangePct <= SIDEWAYS_MAX_RANGE_PCT;
        majorRates.sort((a, b) => b - a);
        const thirdRate = majorRates.length >= 3 ? majorRates[2]! : null;
        const effValue = isSideways && thirdRate !== null ? thirdRate : (coverageOk ? 0 : null);
        const rearm = Math.max(0, th - Math.max(5, hyst));
        if (effValue !== null) {
          thresholdChecks.push({
            ruleKey: 'dump_high_positive_funding',
            kind: 'dump_high_positive_funding',
            direction: 'gte',
            value: effValue,
            threshold: th,
            rearmValue: rearm,
            title: '横盘高正资金费率（多头拥挤预警）',
            summary: `价格 30m 横盘（振幅 ${rangePct.toFixed(2)}%），${hotLabels.length} 家主流所资金费率 ≥+${th}% 年化（${hotLabels.join('、') || '主流所均值过高'}）`,
            recoveryTitle: '横盘高正资金费率回落',
            recoverySummary: `多头拥挤费率或横盘状态已解除（当前第 3 高主流所年化 ${thirdRate !== null ? `${thirdRate.toFixed(1)}%` : '--'}）`,
            metrics: [
              { label: '主流所第 3 高费率', value: `${effValue >= 0 ? '+' : ''}${effValue.toFixed(1)}%`, color: 'orange', sub: `阈值 ≥+${th}% 年化（≥3 家同时达标）` },
              { label: '30m 价格振幅', value: `${rangePct.toFixed(2)}%`, sub: `横盘门槛 ≤${SIDEWAYS_MAX_RANGE_PCT}% · 样本 ${samples.length} 点` },
            ],
            detail: hotLabels.length > 0 ? `达标交易所：${hotLabels.join(' · ')}` : null,
            sourceAvailable: true,
            evidenceComplete: coverageOk && majorRates.length >= 3,
          });
        }
      }

      // 8. 放量拉升伴随 Upbit 负溢价（韩国现货趁拉盘派发）
      if (
        cfg.dumpNegativePremiumPct !== null
        && upbitOk
        && upbit
        && priceOk
        && upbit.premiumPct !== null
        && upbit.volume24hUsd !== null
      ) {
        const th = cfg.dumpNegativePremiumPct;
        const samples = marketMeta.priceSamples;
        const spanMs = samples.length >= 2 ? samples[samples.length - 1]!.at - samples[0]!.at : 0;
        const coverageOk = samples.length >= PUMP_MIN_SAMPLES && spanMs >= PUMP_MIN_SPAN_MS;
        let risePct = 0;
        if (samples.length >= 2) {
          let minP = Infinity;
          for (const s of samples) if (s.priceUsd < minP) minP = s.priceUsd;
          const curP = samples[samples.length - 1]!.priceUsd;
          risePct = minP > 0 ? roundD(((curP - minP) / minP) * 100, 2) : 0;
        }
        const isPumpAndVol = coverageOk && risePct >= PUMP_MIN_RISE_PCT && upbit.volume24hUsd >= PUMP_MIN_UPBIT_VOL_USD;
        const discountPct = roundD(-upbit.premiumPct, 2);
        const effValue = isPumpAndVol ? discountPct : (coverageOk ? 0 : null);
        const rearm = Math.max(0, th - Math.max(0.3, hyst));
        if (effValue !== null) {
          thresholdChecks.push({
            ruleKey: 'dump_pump_negative_premium',
            kind: 'dump_pump_negative_premium',
            direction: 'gte',
            value: effValue,
            threshold: th,
            rearmValue: rearm,
            title: '放量拉升伴 Upbit 负溢价（派发警报）',
            summary: `30m 涨幅 +${risePct.toFixed(2)}% 且 Upbit 24h 量 ${fmtUsdShort(upbit.volume24hUsd)}，但 Upbit 相对 ${upbit.refPriceSource ?? '全球价'} 出现 ${upbit.premiumPct.toFixed(2)}% 负溢价（阈值 ≤-${th}%）`,
            recoveryTitle: 'Upbit 拉升期负溢价收敛',
            recoverySummary: `Upbit 溢价回升至 ${upbit.premiumPct >= 0 ? '+' : ''}${upbit.premiumPct.toFixed(2)}%`,
            metrics: [
              { label: 'Upbit 溢价', value: `${upbit.premiumPct.toFixed(2)}%`, color: 'red', sub: `负溢价阈值 ≤-${th}%` },
              { label: '30m 涨幅 / 24h 量', value: `+${risePct.toFixed(2)}% / ${fmtUsdShort(upbit.volume24hUsd)}`, color: 'orange', sub: `Upbit $${upbit.priceUsd?.toFixed(4) ?? '--'} vs ${upbit.refPriceSource ?? '全球'} $${upbit.refPriceUsd?.toFixed(4) ?? '--'}` },
            ],
            detail: '外盘拉升时韩国现货跟涨乏力形成深度负溢价，常见于主力在 Upbit 借拉升派发筹码',
            sourceAvailable: true,
            evidenceComplete: coverageOk,
          });
        }
      }

      return { marketDirty, thresholdChecks };
    },
    scanStatus(headBlock) {
      const effectiveHead = headBlock ?? lastHeadBlock;
      const behindBlocks = effectiveHead !== null && ledger.lastBlock !== null
        ? Math.max(0, effectiveHead - ledger.lastBlock)
        : 0;
      return {
        state: scanState,
        lastScannedBlock: ledger.lastBlock,
        headBlock: effectiveHead,
        behindBlocks,
        gapBlocks: ledger.gapBlocks,
        ledgerComplete: ledger.ledgerComplete,
        lastScanAt,
        error: lastError,
        discoveredChannels: discoveredChannelSet.size,
      };
    },
    buildView({ upbit, headBlock, refPriceUsd, priceOk }) {
      const usdPrice = priceOk && refPriceUsd !== null && Number.isFinite(refPriceUsd) && refPriceUsd > 0 ? refPriceUsd : null;
      const wallets: CapDumpWalletView[] = CAP_DUMP_WALLET_META.map(meta => {
        const bal = walletBalances.get(meta.key);
        const capBalance = bal?.capBalance ?? null;
        const ethBalance = bal?.ethBalance ?? null;
        return {
          key: meta.key,
          group: meta.group,
          role: meta.role,
          roleLabel: meta.roleLabel,
          addrShort: meta.addrShort,
          capBalance,
          capValueUsd: capBalance !== null && usdPrice !== null ? roundD(capBalance * usdPrice, 2) : null,
          ethBalance,
          gasReady: ethBalance !== null ? ethBalance >= CAP_DUMP_ETH_GAS_READY_MIN : null,
          note: meta.note,
        };
      });
      const inventory = buildCapDumpInventorySummary({
        wallets,
        bybitTrackedOutflowCap: ledger.bybitTrackedOutflowCap,
        refPriceUsd: usdPrice,
      });
      const depositedCap = roundD(ledger.depositedCap, 2);
      const progressVsDec17Pct = roundD((depositedCap / CAP_DUMP_BASELINE.baselineDec17Cap) * 100, 1);
      const hotIn = roundD(ledger.upbitHotExternalInCap, 2);
      const hotOut = roundD(ledger.upbitHotExternalOutCap, 2);
      return {
        progress: {
          roundStartIso: CAP_DUMP_BASELINE.roundStartIso,
          anchorBlock: CAP_DUMP_BASELINE.anchorBlock,
          anchorAtIso: CAP_DUMP_BASELINE.anchorAtIso,
          depositedCap,
          depositedUsd: usdPrice !== null ? roundD(depositedCap * usdPrice, 2) : null,
          depositTxCount: ledger.depositTxCount,
          activeChannels: activeChannelSet.size,
          knownChannels: CAP_DUMP_BASELINE.knownChannels + discoveredChannelSet.size,
          baselineDec17Cap: CAP_DUMP_BASELINE.baselineDec17Cap,
          baselineDec17Channels: CAP_DUMP_BASELINE.baselineDec17Channels,
          progressVsDec17Pct,
          upbitHotExternalInCap: hotIn,
          upbitHotExternalOutCap: hotOut,
          upbitHotNetExternalCap: roundD(hotIn - hotOut, 2),
          ledgerComplete: ledger.ledgerComplete,
        },
        inventory,
        wallets,
        upbit: upbit ?? emptyUpbitMarketView(),
        recentEvents: ledger.recentEvents.map(ev => ({
          ...ev,
          amountUsd: usdPrice !== null ? roundD(ev.amountCap * usdPrice, 2) : null,
        })),
        historicalWaves: CAP_DUMP_HISTORICAL_WAVES,
        scan: this.scanStatus(headBlock),
      };
    },
    depositedCap() {
      return ledger.depositedCap;
    },
    getPendingEventAlerts() {
      return ledger.pendingEventAlerts;
    },
    setPendingEventAlerts(items) {
      ledger.pendingEventAlerts = items.slice(-MAX_PENDING_EVENT_ALERTS);
    },
  };
}
