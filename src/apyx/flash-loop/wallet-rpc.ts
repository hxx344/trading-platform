// Apyx 闪电循环贷热钱包/金库 RPC、区块监听、MEV-Share 与解锁凭据子模块。
import { isDeepStrictEqual } from 'node:util';
import { anySignal } from '../../any-signal.mjs';
import { ContractError } from '../../contracts.ts';
import { add, cmp, isZero, sub } from '../../decimal.ts';
import { isAddress, lower } from '../../mev/codec.ts';
import type { RpcClient } from '../../mev/rpc.ts';
import { decodeAddress, decodeUint256, encodeCall, encodeUint256 } from '../abi.ts';
import { APYX_HEDGE_SYMBOL, ETH_MAINNET_CHAIN_ID, MAX_RPC_HEAD_JUMP_BLOCKS, isFlashLoopRecoveryAction, vaultHeadIsCurrent } from '../contracts.ts';
import { hedgeAccountKey } from '../exec-types.ts';
import type { FlashLoopPositionRecord, FlashLoopUnlockRecord, FlashLoopUnlockStatus } from '../flash-loop-store.ts';
import { findFlashLoopMarketById, getFlashLoopMarket, sanitizeEndpointLabel, sanitizeFlashLoopError } from '../flash-loop-types.ts';
import type { FlashLoopMode, FlashLoopWalletFingerprint } from '../flash-loop-types.ts';
import { buildFlashLoopOwnerCalldata, cleanFlashLoopWalletTemps, createFailoverFlashLoopRpc, flashLoopExpectedCodeHash, flashLoopExpectedOwner, flashLoopMarketId, flashLoopOperatorAddress, flashLoopVaultAddress, isBlockStateNotFoundError, parseFlashLoopWalletRpc, parseFlashLoopWalletSetup, readFlashLoopOnchainState, readFlashLoopWallet, removeFlashLoopWallet, resolveFlashLoopRpcUrl, resolveFlashLoopRpcUrls, resolveFlashLoopWsRpcUrl, writeFlashLoopWallet } from '../flash-loop-wallet.ts';
import type { FlashLoopOnchainStatus, FlashLoopOwnerCalldataReply, FlashLoopWalletFile } from '../flash-loop-wallet.ts';
import { createBlockHeadWatcher } from '../flash-loop-watcher.ts';
import type { BlockHeadInfo, WebSocketConstructor } from '../flash-loop-watcher.ts';
import type { ApyxL205ParticipantLedger } from '../l205-coordinator.ts';
import { createMevShareStream } from '../mev-share.ts';
import { checkRotationNonce, walletWithRotatedOperator } from '../wallet.ts';
import type { FlashLoopEngineHost } from './context.ts';
import { ALIVE_HEARTBEAT_WRITE_MS, DEFAULT_ETH_PRICE_USD, L205_REFRESH_MS, UNLOCK_GET_RECEIPT_SEL, UNLOCK_IS_CLAIMABLE_SEL, UNLOCK_OWNER_OF_SEL, UNLOCK_PREVIEW_CLAIM_SEL, UNLOCK_RECEIPT_LOWER, UNLOCK_REFRESH_MS, WALLET_STATE_POLL_MS, ZERO_ADDR_LOWER, idleWatcherStatus, isDeterministicContractRevert, isWebSocketConstructor, parseHexBigInt, parseOptionalRawUint, wrapRpcWithAbortSignal } from './types.ts';
import type { ActiveFlashLoopMarketMeta, FlashLoopStateView, OpenTxContext } from './types.ts';

export function activeMarketMeta(eng: FlashLoopEngineHost, forMode: FlashLoopMode = eng.mode): ActiveFlashLoopMarketMeta {
  const walletDesc = forMode === 'live' && eng.wallet
    ? findFlashLoopMarketById(flashLoopMarketId(eng.wallet))
    : null;
  const desc = walletDesc ?? getFlashLoopMarket(eng.configState.config.marketKey ?? 'apyusd-usdc');
  return {
    marketKey: desc.key,
    marketIdLower: desc.marketId,
    loanTokenLower: desc.loanToken,
    loanSymbol: desc.loanSymbol,
    loanDecimals: desc.loanDecimals,
    collateralDecimals: desc.collateralDecimals,
    lltvBps: desc.lltvBps,
    requiresStrcHedge: desc.requiresStrcHedge,
  };
}

export function hedgeActiveForCurrentConfig(eng: FlashLoopEngineHost, forMode: FlashLoopMode = eng.mode): boolean {
  return eng.activeMarketMeta(forMode).requiresStrcHedge && eng.configState.config.enableBinanceHedge;
}

export function checkLiveMarketConfigMismatch(eng: FlashLoopEngineHost): string | null {
  if (!eng.wallet) return null;
  const liveMarketMeta = eng.activeMarketMeta('live');
  const cfgMarketKey = eng.configState.config.marketKey ?? 'apyusd-usdc';
  if (cfgMarketKey !== liveMarketMeta.marketKey) {
    return `当前策略配置市场（${cfgMarketKey}）与已绑定实盘金库链上市场（${liveMarketMeta.marketKey}）不一致，禁止以跨市场参数启动实盘`;
  }
  return null;
}

export function resolvePositionMarketIdLower(eng: FlashLoopEngineHost, pos: FlashLoopPositionRecord): string {
  const trimmed = pos.marketId?.trim();
  return trimmed ? trimmed.toLowerCase() : getFlashLoopMarket('apyusd-usdc').marketId.toLowerCase();
}

export function releaseL205Activation(eng: FlashLoopEngineHost): void {
  if (!eng.l205Coordinator || eng.l205ActivationToken === null) return;
  eng.l205Coordinator.releaseActivation('flash_loop', eng.l205ActivationToken);
  eng.l205ActivationToken = null;
}

export function readSelfLedger(eng: FlashLoopEngineHost, accountKey: string): ApyxL205ParticipantLedger {
  let hasUnknownBinding = false;
  let hasAttention = false;
  let ownNetShort = '0';
  let ledgerError: string | null = null;
  const unsettledOrders: Array<{ clientOrderId: string; remoteId: string | null }> = [];
  let hasLiveOnAccount = false;

  const activeLive = eng.store.listActivePositions('live');
  for (const p of activeLive) {
    const hasStrcExposure = !isZero(p.hedgeQty) || !isZero(p.unwoundHedgeQty) || p.status === 'hedging';
    if (!hasStrcExposure) {
      if (p.status === 'attention' && p.binanceAccountKey === accountKey) {
        hasAttention = true;
        hasLiveOnAccount = true;
      }
      continue;
    }
    if (!p.binanceAccountKey) {
      hasUnknownBinding = true;
      continue;
    }
    if (p.binanceAccountKey !== accountKey) continue;
    hasLiveOnAccount = true;
    if (p.status === 'attention') hasAttention = true;
    const net = sub(p.hedgeQty, p.unwoundHedgeQty);
    if (cmp(net, '0') < 0) {
      ledgerError = `持仓 ${p.id.slice(0, 8)} 平空累计(${p.unwoundHedgeQty})超过开空(${p.hedgeQty})`;
    } else if (cmp(net, '0') > 0) {
      ownNetShort = add(ownNetShort, net);
    }
  }

  for (const h of eng.store.listUnsettledHedges()) {
    if (h.mode !== 'live') continue;
    if (!h.binanceAccountKey) {
      hasUnknownBinding = true;
      continue;
    }
    if (h.binanceAccountKey !== accountKey) continue;
    hasLiveOnAccount = true;
    unsettledOrders.push({ clientOrderId: h.clientOrderId, remoteId: h.remoteId });
  }

  const pendingOpenOnAccount = eng.store.listPendingExecTxs('live').some(tx => {
    if (tx.kind !== 'open' || !tx.contextJson) return false;
    try {
      const ctx = JSON.parse(tx.contextJson) as Partial<OpenTxContext>;
      if (!ctx.enableBinanceHedge) return false;
      if (!ctx.binanceAccountKey) return true;
      return ctx.binanceAccountKey === accountKey;
    } catch {
      return true;
    }
  });

  const selfKey = eng.hedger.accountKey();
  const isRunningOnAccount = eng.mode === 'live'
    && (eng.status === 'running' || eng.status === 'paused')
    && eng.hedgeActiveForCurrentConfig()
    && selfKey === accountKey;
  const isLiveTestOpenOnAccount = eng.inFlightLiveTestOpenCount > 0
    && eng.hedgeActiveForCurrentConfig('live')
    && selfKey === accountKey;
  const isAutoResumeOnAccount = eng.pendingAutoResume?.intent.mode === 'live'
    && eng.pendingAutoResume.intent.enableBinanceHedge
    && eng.pendingAutoResume.intent.binanceAccountKey === accountKey;

  return {
    hasUnknownBinding,
    hasAttention,
    ownNetShort,
    ledgerError,
    unsettledOrders,
    inFlightCount: eng.hedger.activeInFlightCount(),
    activeOnAccount: isRunningOnAccount || isLiveTestOpenOnAccount || isAutoResumeOnAccount || hasLiveOnAccount || pendingOpenOnAccount,
  };
}

export function persistAliveHeartbeat(eng: FlashLoopEngineHost, force = false): void {
  if (eng.closed) return;
  if (!force && eng.status !== 'running' && eng.status !== 'paused') return;
  const t = eng.now();
  if (!force && t - eng.lastAliveWriteAt < ALIVE_HEARTBEAT_WRITE_MS) return;
  eng.lastAliveWriteAt = t;
  try {
    eng.store.setMeta('last_alive_at', String(t));
  } catch {
    // ignore transient meta write error
  }
}

export function pruneReceiptSearches(eng: FlashLoopEngineHost): void {
  if (eng.closed || eng.receiptSearches.size === 0) return;
  const activeHashes = new Set<string>();
  for (const tx of eng.store.listPendingExecTxs('live')) activeHashes.add(tx.txHash.toLowerCase());
  for (const tx of eng.store.listTipConfirmedTxs('live')) activeHashes.add(tx.txHash.toLowerCase());
  for (const key of [...eng.receiptSearches.keys()]) {
    if (!activeHashes.has(key.toLowerCase())) {
      eng.receiptSearches.delete(key);
      try { eng.store.savePendingReceiptSearch(key, undefined); } catch { /* ignore */ }
    }
  }
}

export function currentWalletFingerprint(eng: FlashLoopEngineHost): FlashLoopWalletFingerprint | null {
  if (!eng.wallet) return null;
  return {
    vaultAddress: flashLoopVaultAddress(eng.wallet),
    operatorAddress: flashLoopOperatorAddress(eng.wallet),
    expectedOwner: flashLoopExpectedOwner(eng.wallet),
    expectedCodeHash: flashLoopExpectedCodeHash(eng.wallet),
    marketId: flashLoopMarketId(eng.wallet),
  };
}

export function walletFingerprintMatches(eng: FlashLoopEngineHost, expected: FlashLoopWalletFingerprint | null): boolean {
  const actual = eng.currentWalletFingerprint();
  if (!expected || !actual) return false;
  return expected.vaultAddress === actual.vaultAddress
    && expected.operatorAddress === actual.operatorAddress
    && expected.expectedOwner === actual.expectedOwner
    && expected.expectedCodeHash === actual.expectedCodeHash
    && expected.marketId === actual.marketId;
}

export function resolveEthPriceUsd(eng: FlashLoopEngineHost): number {
  try {
    const val = eng.getEthPriceUsd?.();
    if (typeof val === 'number' && Number.isFinite(val) && val > 100 && val < 1_000_000) {
      return val;
    }
  } catch {
    // ignore provider failure and fall back to conservative estimate
  }
  return DEFAULT_ETH_PRICE_USD;
}

export function resolveEffectiveWsUrl(eng: FlashLoopEngineHost): string | null {
  return resolveFlashLoopWsRpcUrl(eng.wallet);
}

export function operatorAddress(eng: FlashLoopEngineHost): string | null {
  return eng.wallet ? flashLoopOperatorAddress(eng.wallet) : null;
}

export function vaultAddress(eng: FlashLoopEngineHost): string | null {
  return eng.wallet ? flashLoopVaultAddress(eng.wallet) : null;
}

export function walletAddresses(eng: FlashLoopEngineHost): string[] {
  const out = new Set<string>();
  const op = eng.operatorAddress();
  const vault = eng.vaultAddress();
  if (op) out.add(op);
  if (vault) out.add(vault);
  return [...out];
}

export function recordVerifiedHttpBlock(eng: FlashLoopEngineHost, blockNumber: number, observedAtMs = eng.now()): boolean {
  if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0) return false;
  const prev = eng.lastVerifiedHttpBlock;
  if (prev) {
    const elapsedBlocks = Math.ceil(Math.max(0, observedAtMs - prev.observedAtMs) / 12_000);
    const maxAllowed = prev.blockNumber + elapsedBlocks + MAX_RPC_HEAD_JUMP_BLOCKS;
    if (blockNumber > maxAllowed) {
      eng.log(`忽略异常跳变的 HTTP 块高 #${blockNumber}（基线 #${prev.blockNumber}，上限 #${maxAllowed}）`);
      return false;
    }
    if (blockNumber < prev.blockNumber) return false;
  }
  eng.lastVerifiedHttpBlock = { blockNumber, observedAtMs };
  return true;
}

export function resetBlockHeightState(eng: FlashLoopEngineHost, clearOnchain = false): void {
  eng.lastBlockNumber = null;
  eng.lastVerifiedHttpBlock = null;
  eng.lastBlockHead = null;
  eng.lastConsumedBlockHeadHash = null;
  eng.pendingBlockNumber = null;
  eng.cachedFailoverRpc?.rpc.resetHighWatermark();
  eng.cachedFailoverRpc = null;
  eng.vaultSeenHeight.clear();
  eng.lastFarDeadlineAlertAt.clear();
  if (clearOnchain) {
    eng.onchainStatus = null;
    eng.onchainError = null;
  }
}

export function syncHealedWatermark(eng: FlashLoopEngineHost, newHeight: number, observedAtMs: number): void {
  if (!Number.isSafeInteger(newHeight) || newHeight <= 0) return;
  const prevHttp = eng.lastVerifiedHttpBlock?.blockNumber ?? 0;
  if (prevHttp === 0 || prevHttp - newHeight > MAX_RPC_HEAD_JUMP_BLOCKS || newHeight >= prevHttp) {
    eng.lastVerifiedHttpBlock = { blockNumber: newHeight, observedAtMs };
  }
  if (eng.wallet) {
    const key = vaultHeightKey(eng, eng.wallet);
    const prevSeen = eng.vaultSeenHeight.get(key);
    if (prevSeen && prevSeen.height - newHeight > MAX_RPC_HEAD_JUMP_BLOCKS) {
      eng.vaultSeenHeight.set(key, { height: newHeight, observedAtMs });
    }
  }
  if (eng.lastBlockNumber !== null && eng.lastBlockNumber - newHeight > MAX_RPC_HEAD_JUMP_BLOCKS) {
    eng.lastBlockNumber = newHeight;
    eng.lastBlockHead = null;
    eng.lastConsumedBlockHeadHash = null;
    eng.pendingBlockNumber = null;
  }
  if (eng.onchainStatus && eng.onchainStatus.blockNumber - newHeight > MAX_RPC_HEAD_JUMP_BLOCKS) {
    eng.onchainStatus = null;
    eng.onchainError = null;
  }
  eng.watcher?.resetHighWatermark(newHeight, observedAtMs);
  eng.log(`循环贷多 RPC 高水位自愈至 #${newHeight}，已同步下调引擎已核实高度基线（原 HTTP 基线 #${prevHttp}）`);
}

export async function verifyRpcUrlsMainnetChainId(eng: FlashLoopEngineHost, urls: readonly string[], signal: AbortSignal): Promise<void> {
  if (urls.length === 0) return;
  const verifySignal = anySignal([signal], 5_000);
  await Promise.all(urls.map(async url => {
    const client = eng.customRpcFactory
      ? eng.customRpcFactory(url, verifySignal)
      : eng.makeRpc(url, verifySignal);
    let rawChainId: unknown;
    try {
      rawChainId = await client.request('eth_chainId', [], 5_000);
    } catch (err) {
      throw new ContractError(
        400,
        'rpc_chain_verify_failed',
        `RPC 端点 ${sanitizeEndpointLabel(url)} eth_chainId 校验失败：${sanitizeFlashLoopError(err)}`,
      );
    }
    const normalized = typeof rawChainId === 'string' ? rawChainId.trim().toLowerCase() : '';
    const parsedCid = /^0x[0-9a-f]+$/.test(normalized) ? BigInt(normalized) : null;
    if (parsedCid !== ETH_MAINNET_CHAIN_ID) {
      throw new ContractError(
        400,
        'wrong_chain',
        `RPC 端点 ${sanitizeEndpointLabel(url)} 返回链编号 ${normalized || String(rawChainId)}，并非以太坊主网（0x1），已拒绝保存`,
      );
    }
  }));
}

async function verifyWsMainnetChainId(eng: FlashLoopEngineHost, wsUrl: string, signal: AbortSignal): Promise<void> {
  const globalWs: unknown = Reflect.get(globalThis, 'WebSocket');
  const WsCtor = eng.WebSocketImpl
    ?? (isWebSocketConstructor(globalWs) ? globalWs : undefined);
  if (!WsCtor) {
    throw new ContractError(400, 'ws_chain_verify_failed', '当前运行时缺少 WebSocket 实现，无法校验 WS RPC 链编号');
  }
  const wsLabel = sanitizeEndpointLabel(wsUrl);
  const verifySignal = anySignal([signal], 5_000);
  let activeSock: InstanceType<WebSocketConstructor>;
  try {
    activeSock = new WsCtor(wsUrl);
  } catch (err) {
    throw new ContractError(400, 'ws_chain_verify_failed', `WS 端点 ${wsLabel} 连接初始化失败：${sanitizeFlashLoopError(err)}`);
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const reqId = 1;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      activeSock.removeEventListener('open', onOpen);
      activeSock.removeEventListener('message', onMessage);
      activeSock.removeEventListener('error', onError);
      activeSock.removeEventListener('close', onClose);
      verifySignal.removeEventListener('abort', onAbort);
      try { activeSock.close(1000, 'chain-verify-done'); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve();
    };
    const onAbort = (): void => {
      finish(new ContractError(400, 'ws_chain_verify_failed', `WS 端点 ${wsLabel} eth_chainId 校验超时或已中止`));
    };
    const onOpen = (): void => {
      try {
        activeSock.send(JSON.stringify({ jsonrpc: '2.0', id: reqId, method: 'eth_chainId', params: [] }));
      } catch (err) {
        finish(new ContractError(400, 'ws_chain_verify_failed', `WS 端点 ${wsLabel} 发送 eth_chainId 失败：${sanitizeFlashLoopError(err)}`));
      }
    };
    const onMessage = (rawEvent: unknown): void => {
      const rawData = rawEvent && typeof rawEvent === 'object' && 'data' in rawEvent
        ? (rawEvent as { data: unknown }).data
        : rawEvent;
      let text: string | null = null;
      if (typeof rawData === 'string') text = rawData;
      else if (rawData instanceof Uint8Array) text = Buffer.from(rawData).toString('utf8');
      else if (rawData instanceof ArrayBuffer) text = Buffer.from(rawData).toString('utf8');
      if (!text) return;
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const msg = parsed as { id?: unknown; result?: unknown; error?: unknown };
      if (msg.id !== reqId) return;
      if (msg.error) {
        const errText = typeof (msg.error as { message?: unknown }).message === 'string'
          ? (msg.error as { message: string }).message
          : 'eth_chainId 返回错误';
        finish(new ContractError(400, 'ws_chain_verify_failed', `WS 端点 ${wsLabel} eth_chainId 校验失败：${sanitizeFlashLoopError(errText)}`));
        return;
      }
      const normalized = typeof msg.result === 'string' ? msg.result.trim().toLowerCase() : '';
      const parsedCid = /^0x[0-9a-f]+$/.test(normalized) ? BigInt(normalized) : null;
      if (parsedCid !== ETH_MAINNET_CHAIN_ID) {
        finish(new ContractError(
          400,
          'wrong_chain',
          `WS 端点 ${wsLabel} 返回链编号 ${normalized || String(msg.result)}，并非以太坊主网（0x1），已拒绝保存`,
        ));
        return;
      }
      finish();
    };
    const onError = (rawEvent: unknown): void => {
      const detail = rawEvent && typeof rawEvent === 'object' && 'message' in rawEvent
        ? String((rawEvent as { message: unknown }).message)
        : '连接错误';
      finish(new ContractError(400, 'ws_chain_verify_failed', `WS 端点 ${wsLabel} 连接失败：${sanitizeFlashLoopError(detail)}`));
    };
    const onClose = (rawEvent: unknown): void => {
      const code = rawEvent && typeof rawEvent === 'object' && 'code' in rawEvent
        ? Number((rawEvent as { code: unknown }).code)
        : 0;
      finish(new ContractError(400, 'ws_chain_verify_failed', `WS 端点 ${wsLabel} 在返回 eth_chainId 前关闭${code ? ` (code=${code})` : ''}`));
    };
    if (verifySignal.aborted) {
      onAbort();
      return;
    }
    activeSock.addEventListener('open', onOpen);
    activeSock.addEventListener('message', onMessage);
    activeSock.addEventListener('error', onError);
    activeSock.addEventListener('close', onClose);
    verifySignal.addEventListener('abort', onAbort, { once: true });
    if (activeSock.readyState === 1) {
      onOpen();
    }
  });
}

function purgeRevokedWalletMemory(eng: FlashLoopEngineHost, reason: string): void {
  eng.wallet = null;
  eng.onchainStatus = null;
  eng.onchainError = reason;
  eng.latestQuote = null;
  eng.lastWalletPollAt = 0;
  eng.resetBlockHeightState();
  eng.walletEpoch++;
  if (eng.pendingAutoResume?.intent.mode === 'live') {
    const pending = eng.pendingAutoResume;
    eng.blockAutoResume(pending.intent, reason, pending.attempts + 1);
  }
  eng.log(reason);
  if (eng.mode === 'live' && (eng.status === 'running' || eng.status === 'paused')) {
    eng.scheduleHalt('磁盘循环贷热钱包凭据已被移除或篡改（L207）');
  }
}

/** L207：读写或签名前核对 apyx-flash-loop-wallet.json 仍在磁盘且 5 元组身份未变，被删除或篡改则立即吊销内存私钥。 */
export function ensureWalletOnDisk(eng: FlashLoopEngineHost, expected: FlashLoopWalletFile): FlashLoopWalletFile | null {
  let disk: FlashLoopWalletFile | null = null;
  try {
    disk = readFlashLoopWallet(eng.dataDir);
  } catch {
    disk = null;
  }
  if (
    !disk
    || disk.operatorPrivateKey !== expected.operatorPrivateKey
    || lower(disk.vaultAddress) !== lower(expected.vaultAddress)
    || lower(disk.expectedOwner) !== lower(expected.expectedOwner)
    || disk.expectedCodeHash.toLowerCase() !== expected.expectedCodeHash.toLowerCase()
    || disk.marketId.toLowerCase() !== expected.marketId.toLowerCase()
  ) {
    purgeRevokedWalletMemory(eng, '磁盘上的 apyx-flash-loop-wallet.json 已被移除或更换，热钱包已立即吊销');
    return null;
  }
  return disk;
}

export function reloadWalletFromDisk(eng: FlashLoopEngineHost): void {
  cleanFlashLoopWalletTemps(eng.dataDir);
  eng.wallet = null;
  eng.walletError = null;
  eng.onchainStatus = null;
  eng.onchainError = null;
  eng.resetBlockHeightState();

  try {
    const loaded = readFlashLoopWallet(eng.dataDir);
    if (loaded) {
      const opAddr = flashLoopOperatorAddress(loaded);
      const vaultAddr = flashLoopVaultAddress(loaded);
      const others = eng.otherWallets();
      if (others.some(o => isAddress(o) && (lower(o) === opAddr || lower(o) === vaultAddr))) {
        eng.walletError = '已录入循环贷钱包与平台其他模块（ASTER / MEV / CoW）共用地址，已拒绝采用';
        eng.log(eng.walletError);
      } else {
        eng.wallet = loaded;
      }
    }
  } catch (error) {
    eng.walletError = sanitizeFlashLoopError(error);
    eng.log(`读取循环贷钱包失败：${eng.walletError}`);
  }
}

// ---- Block Head Watcher ----

export function stopBlockWatcher(eng: FlashLoopEngineHost): void {
  if (eng.watcher) {
    eng.watcher.stop();
    eng.watcher = null;
  }
  eng.watcherStatus = idleWatcherStatus(eng.resolveEffectiveWsUrl() !== null);
}

export function stopMevShareStream(eng: FlashLoopEngineHost): void {
  if (eng.mevShareStream) {
    eng.mevShareStream.stop();
    eng.mevShareStream = null;
  }
  eng.mevShareStatus = null;
}

export function startMevShareStream(eng: FlashLoopEngineHost): void {
  eng.stopMevShareStream();
  if (eng.closed || eng.draining || eng.status !== 'running' || eng.mode !== 'live') return;
  if (!eng.configState.config.mevShareEnabled || !eng.wallet) return;
  try {
    const stream = createMevShareStream({
      fetchImpl: eng.fetchImpl,
      now: eng.now,
      onHint: hint => {
        void eng.onMevShareHint(hint).catch(err => {
          eng.log(`MEV-Share hint 处理异常：${sanitizeFlashLoopError(err)}`);
        });
      },
      onStatusChange: st => {
        eng.mevShareStatus = st;
      },
      log: (level, message) => {
        if (level === 'error' || level === 'warn') eng.log(`[mev-share:${level}] ${message}`);
      },
    });
    eng.mevShareStream = stream;
    stream.start();
    eng.mevShareStatus = stream.getStatus();
  } catch (err) {
    eng.log(`启动 MEV-Share SSE 流失败：${sanitizeFlashLoopError(err)}`);
  }
}

export function startBlockWatcher(eng: FlashLoopEngineHost): void {
  eng.stopBlockWatcher();
  if (eng.closed || eng.draining || eng.status !== 'running') return;
  const wsUrl = eng.resolveEffectiveWsUrl();
  const watcher = createBlockHeadWatcher({
    wsUrl,
    httpPollFallbackMs: 2_500,
    expectedChainId: ETH_MAINNET_CHAIN_ID,
    getHttpAnchor: () => eng.lastVerifiedHttpBlock,
    maxWsAheadBlocks: 16,
    readLatestBlock: async signal => {
      const snap = eng.getMonitorSnapshot();
      const fallbackFromSnapshot = (): BlockHeadInfo | null => {
        if (snap.stale || !snap.blockNumber || !snap.blockTimestamp) return null;
        const nowMs = eng.now();
        const prevHttp = eng.lastVerifiedHttpBlock;
        const seenHeight = prevHttp?.blockNumber ?? 0;
        const maxHeight = prevHttp
          ? prevHttp.blockNumber + Math.ceil(Math.max(0, nowMs - prevHttp.observedAtMs) / 12_000) + MAX_RPC_HEAD_JUMP_BLOCKS
          : undefined;
        if (!vaultHeadIsCurrent(snap.blockNumber, snap.blockTimestamp, nowMs, seenHeight, maxHeight)) return null;
        return {
          number: snap.blockNumber,
          hash: null,
          parentHash: null,
          timestamp: snap.blockTimestamp,
          baseFeePerGasWei: null,
        };
      };
      if (!eng.wallet) return fallbackFromSnapshot();
      const liveWallet = eng.ensureWalletOnDisk(eng.wallet);
      if (!liveWallet) return fallbackFromSnapshot();
      try {
        const rpc = eng.createExecutionRpc(liveWallet, signal ?? eng.ioStopCtrl.signal);
        const blockReplies = await rpc.batch([{ method: 'eth_getBlockByNumber', params: ['latest', false] }]);
        const rawBlock = blockReplies[0]?.ok ? blockReplies[0].result as Record<string, unknown> | null : null;
        if (rawBlock && typeof rawBlock === 'object') {
          const num = parseHexBigInt(rawBlock.number);
          if (num !== null && num > 0n && num <= BigInt(Number.MAX_SAFE_INTEGER)) {
            const blockNumber = Number(num);
            const tsSec = parseHexBigInt(rawBlock.timestamp);
            const tsMs = tsSec !== null && tsSec > 0n && tsSec <= BigInt(Number.MAX_SAFE_INTEGER) / 1000n
              ? Number(tsSec) * 1000
              : null;
            const nowMs = eng.now();
            const prevHttp = eng.lastVerifiedHttpBlock;
            const seenHeight = prevHttp?.blockNumber ?? 0;
            const maxHeight = prevHttp
              ? prevHttp.blockNumber + Math.ceil(Math.max(0, nowMs - prevHttp.observedAtMs) / 12_000) + MAX_RPC_HEAD_JUMP_BLOCKS
              : undefined;
            if (tsMs === null || !vaultHeadIsCurrent(blockNumber, tsMs, nowMs, seenHeight, maxHeight)) {
              eng.log(`HTTP 兜底轮询区块 #${blockNumber} 缺少有效时间戳、滞后或跳变超限，已拒绝（禁止回退无时间戳 eth_blockNumber）`);
              return null;
            }
            if (!eng.recordVerifiedHttpBlock(blockNumber, nowMs)) {
              return null;
            }
            // R10 + P2-2：HTTP 兜底轮询仅传递区块时间戳供 watcher 核验并更新 lastHttpAnchor，保持 hash/baseFee 为 null，
            // 避免阻塞同高度真实 WS newHeads 补全 lastHead，也不将 HTTP 轮询伪装为 WS 区块头跳过链上块头读取
            return {
              number: blockNumber,
              hash: null,
              parentHash: null,
              timestamp: tsMs,
              baseFeePerGasWei: null,
            };
          }
        }
      } catch {
        // fallback to fresh monitor snapshot block
      }
      return fallbackFromSnapshot();
    },
    onNewBlock: (blockNumber, _receivedAt, _source, head) => {
      eng.onBlockHead(blockNumber, head);
    },
    onSwapLog: event => {
      eng.onCurveSwapLog(event);
    },
    onStatusChange: status => {
      eng.watcherStatus = status;
    },
    log: (level, message) => {
      if (level === 'error' || level === 'warn') eng.log(`[watcher:${level}] ${message}`);
    },
    WebSocketImpl: eng.WebSocketImpl,
    now: eng.now,
  });
  eng.watcher = watcher;
  watcher.start();
  eng.watcherStatus = watcher.getStatus();
  eng.startMevShareStream();
}

function vaultHeightKey(eng: FlashLoopEngineHost, wallet: FlashLoopWalletFile): string {
  return [
    flashLoopVaultAddress(wallet),
    flashLoopExpectedOwner(wallet),
    flashLoopExpectedCodeHash(wallet),
    flashLoopMarketId(wallet),
  ].join('|');
}

export function findForeignLiveState(eng: FlashLoopEngineHost, targetVaultLower: string): {
  foreignPosCount: number;
  foreignTxCount: number;
  foreignHedgeCount: number;
} {
  const activeLive = eng.store.listActivePositions('live');
  const foreignPos = activeLive.filter(p => !p.vaultAddress || lower(p.vaultAddress) !== targetVaultLower);
  const seenTxIds = new Set<string>();
  const foreignTxs: Array<{ id: string }> = [];
  for (const t of [...eng.store.listPendingTxs('live'), ...eng.store.listTipConfirmedTxs('live')]) {
    if (seenTxIds.has(t.id)) continue;
    seenTxIds.add(t.id);
    if (!t.walletAddress || lower(t.walletAddress) !== targetVaultLower) {
      foreignTxs.push(t);
    }
  }
  const foreignHedges = eng.store.listUnsettledHedges().filter(h => {
    if (h.mode !== 'live') return false;
    const p = eng.store.getPosition(h.positionId);
    return !p || !p.vaultAddress || lower(p.vaultAddress) !== targetVaultLower;
  });
  const currentVaultLower = eng.wallet ? lower(flashLoopVaultAddress(eng.wallet)) : null;
  const inFlightHedgeCount = eng.hedger.activeInFlightCount();
  const foreignInFlightHedges = inFlightHedgeCount > 0 && (!currentVaultLower || currentVaultLower !== targetVaultLower)
    ? inFlightHedgeCount
    : 0;
  return {
    foreignPosCount: foreignPos.length,
    foreignTxCount: foreignTxs.length,
    foreignHedgeCount: foreignHedges.length + foreignInFlightHedges,
  };
}

export function createExecutionRpc(eng: FlashLoopEngineHost, wallet: FlashLoopWalletFile | null, signal: AbortSignal): RpcClient {
  const urls = resolveFlashLoopRpcUrls(wallet, eng.configState.config.rpcUrls);
  const useFailover = urls.length > 1 && (
    !eng.customRpcFactory
    || (wallet?.rpcUrls?.length ?? 0) > 0
    || eng.configState.config.rpcUrls.length > 0
  );
  if (useFailover) {
    // P2：复用持久化 failover RPC 实例以跨调用保留各端点冷却时间与高水位（尤其紧急停机与减险时免重复撞死节点）
    const urlsKey = urls.join('\0');
    const verifiedHttpHeight = eng.lastVerifiedHttpBlock?.blockNumber ?? 0;
    if (!eng.cachedFailoverRpc || eng.cachedFailoverRpc.urlsKey !== urlsKey) {
      const onWatermarkHealed = (newHeight: number, observedAtMs: number) => {
        eng.syncHealedWatermark(newHeight, observedAtMs);
      };
      const rpc = eng.customRpcFactory
        ? createFailoverFlashLoopRpc({
          urls,
          createClient: url => eng.customRpcFactory!(url, eng.ioStopCtrl.signal),
          signal: eng.ioStopCtrl.signal,
          now: eng.now,
          initialHighWatermark: verifiedHttpHeight,
          onWatermarkHealed,
        })
        : createFailoverFlashLoopRpc({
          urls,
          fetchImpl: eng.fetchImpl,
          signal: eng.ioStopCtrl.signal,
          now: eng.now,
          initialHighWatermark: verifiedHttpHeight,
          onWatermarkHealed,
        });
      eng.cachedFailoverRpc = { urlsKey, rpc };
    }
    const persistent = eng.cachedFailoverRpc.rpc;
    return signal === eng.ioStopCtrl.signal ? persistent : wrapRpcWithAbortSignal(persistent, signal);
  }
  if (eng.customRpcFactory) {
    return eng.customRpcFactory(urls[0] ?? resolveFlashLoopRpcUrl(wallet), signal);
  }
  return eng.makeRpc(resolveFlashLoopRpcUrl(wallet), signal);
}

async function readBoundFlashLoopVault(eng: FlashLoopEngineHost,
  rpc: RpcClient,
  wallet: FlashLoopWalletFile,
  recordHeight = true,
  allowHeadReuse = false,
): Promise<{ live: FlashLoopOnchainStatus; headBoundsValid: boolean }> {
  const key = vaultHeightKey(eng, wallet);
  const seen = eng.vaultSeenHeight.get(key);
  const seenHeight = seen?.height ?? 0;
  const nowBeforeRead = eng.now();
  const maxHeightBeforeRead = seen
    ? seen.height + Math.ceil(Math.max(0, nowBeforeRead - seen.observedAtMs) / 12_000) + MAX_RPC_HEAD_JUMP_BLOCKS
    : undefined;
  const head = allowHeadReuse ? eng.lastBlockHead : null;
  const isFreshHead = head !== null && (
    head.number > seenHeight
    || (head.number === seenHeight && Boolean(head.hash) && head.hash !== eng.lastConsumedBlockHeadHash)
  );
  const usableHeader = isFreshHead
    && head.timestamp !== null
    && head.baseFeePerGasWei !== null
    && vaultHeadIsCurrent(head.number, head.timestamp, nowBeforeRead, seenHeight, maxHeightBeforeRead)
    ? head
    : null;
  if (usableHeader && usableHeader.hash) {
    eng.lastConsumedBlockHeadHash = usableHeader.hash;
  }
  const live = await readFlashLoopOnchainState(
    rpc,
    flashLoopVaultAddress(wallet),
    flashLoopOperatorAddress(wallet),
    flashLoopExpectedCodeHash(wallet),
    flashLoopMarketId(wallet),
    eng.now,
    {
      ...(usableHeader ? { blockHeader: usableHeader } : {}),
      ...(wallet.adapterAddress ? { adapterAddress: wallet.adapterAddress } : {}),
    },
  );
  const nowAfterRead = eng.now();
  // 须在 await 之后重读 vaultSeenHeight，确保读取期间 failover RPC 自愈同步下调后的基线立即生效
  const seenAfter = eng.vaultSeenHeight.get(key);
  const seenHeightAfter = seenAfter?.height ?? 0;
  const maxHeightAfterRead = seenAfter
    ? seenAfter.height + Math.ceil(Math.max(0, nowAfterRead - seenAfter.observedAtMs) / 12_000) + MAX_RPC_HEAD_JUMP_BLOCKS
    : undefined;
  const currentHead = vaultHeadIsCurrent(live.blockNumber, live.blockTimestamp, nowAfterRead, seenHeightAfter, maxHeightAfterRead);
  const headBoundsValid = Number.isSafeInteger(live.blockNumber)
    && live.blockNumber > 0
    && live.blockNumber >= seenHeightAfter
    && (maxHeightAfterRead === undefined || live.blockNumber <= maxHeightAfterRead)
    && live.blockTimestamp > 0
    && live.blockTimestamp <= nowAfterRead + 30_000;
  if (live.codeVerified && !live.error && !currentHead) {
    live.error = '节点最新区块滞后、超前、异常跳变或低于已核实的金库区块';
  }
  if (recordHeight && currentHead && live.codeVerified) {
    const prev = eng.vaultSeenHeight.get(key);
    const nextHeight = Math.max(prev?.height ?? 0, live.blockNumber);
    eng.vaultSeenHeight.set(key, { height: nextHeight, observedAtMs: nowAfterRead });
  }
  return { live, headBoundsValid };
}

export async function refreshWalletOnchainState(eng: FlashLoopEngineHost,
  signal: AbortSignal,
  force = false,
  minBlockNumber?: number,
  allowHeadReuse = false,
): Promise<boolean> {
  if (!eng.wallet || eng.closed || signal.aborted) return false;
  const t = eng.now();
  if (!force && minBlockNumber === undefined && t - eng.lastWalletPollAt < WALLET_STATE_POLL_MS) {
    return Boolean(eng.onchainStatus?.positionState && !eng.onchainError && !eng.onchainStatus.error);
  }
  const wallet = eng.ensureWalletOnDisk(eng.wallet);
  if (!wallet) return false;
  const epoch = eng.walletEpoch;
  const rpc = eng.createExecutionRpc(wallet, signal);
  const retryDelaysMs = minBlockNumber !== undefined ? [0, 250, 500, 1_000] : [0];
  let updated = false;
  for (let i = 0; i < retryDelaysMs.length; i++) {
    const delay = retryDelaysMs[i]!;
    if (delay > 0) await eng.sleep(delay, signal);
    if (epoch !== eng.walletEpoch || eng.closed || signal.aborted) return false;
    const tryHeadReuse = allowHeadReuse && i === 0 && minBlockNumber === undefined;
    try {
      let readRes: { live: FlashLoopOnchainStatus; headBoundsValid: boolean };
      try {
        readRes = await readBoundFlashLoopVault(eng, rpc, wallet, true, tryHeadReuse);
      } catch (headErr) {
        // P2-1：WS 透传显式 blockTag 遇 header not found / unknown block / missing trie node 时，立即回退 'latest' 重试一次
        if (tryHeadReuse && isBlockStateNotFoundError(headErr) && epoch === eng.walletEpoch && !eng.closed && !signal.aborted) {
          readRes = await readBoundFlashLoopVault(eng, rpc, wallet, true, false);
        } else {
          throw headErr;
        }
      }
      if (epoch !== eng.walletEpoch || eng.closed || signal.aborted) return false;
      const { live: next, headBoundsValid } = readRes;
      // P1-D12（L223，对齐 exec/wallet-ops.ts:713-716, 790-813）：越界/跳变/回退块高快照严禁覆写 eng.onchainStatus 且不推进 lastWalletPollAt 节流
      if (!headBoundsValid) {
        eng.onchainError = next.error ?? '本次循环贷金库状态区块超前、异常跳变或低于已核实的区块高度';
        if (minBlockNumber === undefined || i === retryDelaysMs.length - 1) return false;
        continue;
      }
      eng.onchainStatus = next;
      eng.onchainError = next.error;
      const polledAt = eng.now();
      eng.lastWalletPollAt = polledAt;
      updated = true;
      if (!next.error && next.codeVerified && next.blockNumber > 0) {
        if (eng.recordVerifiedHttpBlock(next.blockNumber, polledAt)) {
          if (eng.lastBlockNumber === null || next.blockNumber > eng.lastBlockNumber) {
            eng.lastBlockNumber = next.blockNumber;
          }
        }
      }
      if (minBlockNumber === undefined || next.blockNumber >= minBlockNumber) {
        return Boolean(next.positionState && !next.error);
      }
    } catch (error) {
      if (epoch !== eng.walletEpoch || signal.aborted) return false;
      eng.onchainError = sanitizeFlashLoopError(error);
      if (minBlockNumber === undefined || i === retryDelaysMs.length - 1) return false;
    }
  }
  if (minBlockNumber !== undefined) {
    if (!eng.onchainStatus || eng.onchainStatus.blockNumber < minBlockNumber) {
      return false;
    }
  }
  return updated && Boolean(eng.onchainStatus?.positionState && !eng.onchainError && !eng.onchainStatus.error);
}

/**
 * 纯只读链上快照采集（供 liveTestPreview 预检使用）：
 * - 不改写 eng.onchainStatus / eng.onchainError / eng.lastWalletPollAt / eng.lastBlockNumber / eng.vaultSeenHeight，
 *   客户端中途断开或超时绝不污染运行态 Keeper、对账或总览健康判定。
 */
export async function readWalletOnchainSnapshotReadOnly(
  eng: FlashLoopEngineHost,
  signal: AbortSignal,
): Promise<{ status: FlashLoopOnchainStatus | null; error: string | null }> {
  if (!eng.wallet) return { status: null, error: null };
  if (eng.closed || signal.aborted) {
    return { status: null, error: signal.aborted ? '预检请求已取消' : '引擎已关闭' };
  }
  const wallet = eng.ensureWalletOnDisk(eng.wallet);
  if (!wallet) {
    return { status: null, error: '磁盘循环贷热钱包已移除或变更（L207）' };
  }
  const rpc = eng.createExecutionRpc(wallet, signal);
  try {
    const { live: next, headBoundsValid } = await readBoundFlashLoopVault(eng, rpc, wallet, false, false);
    if (!headBoundsValid) {
      return { status: null, error: next.error ?? '本次循环贷金库状态区块超前、异常跳变或低于已核实的区块高度' };
    }
    return { status: next, error: next.error };
  } catch (error) {
    return { status: null, error: sanitizeFlashLoopError(error) };
  }
}

export async function refreshL205Status(eng: FlashLoopEngineHost, signal: AbortSignal, force = false): Promise<void> {
  if (signal.aborted) return;
  if (!eng.hedgeActiveForCurrentConfig('live')) {
    eng.l205BlockedReason = null;
    return;
  }
  if (!eng.binance || !eng.binanceBinding) {
    eng.l205BlockedReason = '未配置 Binance 执行账户（需先启用 oil 的 Binance 账户）';
    return;
  }
  const t = eng.now();
  if (!force && t - eng.lastL205CheckAt < L205_REFRESH_MS) return;
  const prevCheckAt = eng.lastL205CheckAt;
  eng.lastL205CheckAt = t;
  const abortedRestore = (): boolean => {
    if (!signal.aborted) return false;
    if (eng.lastL205CheckAt === t) eng.lastL205CheckAt = prevCheckAt;
    return true;
  };

  try {
    const key = hedgeAccountKey(eng.binanceBinding);
    if (!key) {
      eng.l205BlockedReason = 'Binance 执行账户绑定无效';
      return;
    }

    // P1-7 / S5：接入共享 L205 协调器（支持 CoW 与循环贷共享 STRCUSDT 子账本，并在途严禁清错）
    if (eng.l205Coordinator) {
      const res = await eng.l205Coordinator.verifyAccount({
        engineId: 'flash_loop',
        binance: eng.binance,
        binding: eng.binanceBinding,
        signal,
        queued: force,
        extraExternal: {
          readLocalL205: eng.readLocalL205,
          peerBusySymbols: eng.peerBusySymbols,
        },
        selfLedgerFallback: eng.readSelfLedger(key),
      });
      if (abortedRestore()) return;
      if (res.status === 'busy_inflight') {
        // 严禁在途清空既有 l205BlockedReason（fail-closed）
        return;
      }
      if (res.status === 'blocked') {
        eng.l205BlockedReason = res.reason ?? 'L205 共享子账本核验未通过';
        if (res.driftKind === 'adl_deficit') {
          eng.onAlert?.('apyx-fault', `【Apyx 循环贷 L205 ADL 告警】${eng.l205BlockedReason}`);
        }
        return;
      }
      eng.l205BlockedReason = null;
      return;
    }

    if (eng.readLocalL205) {
      const local = eng.readLocalL205();
      const hit = local.get(APYX_HEDGE_SYMBOL);
      if (hit) {
        eng.l205BlockedReason = `L205 本地冲突：${hit}`;
        return;
      }
    }
    if (eng.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
      eng.l205BlockedReason = `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被 Apyx CoW 或其他模块占用`;
      return;
    }
    // P1-7：在途对冲期间严禁清空既有阻断原因（绝不 fail-open）
    if (eng.hedger.activeInFlightCount() > 0) {
      return;
    }

    const ledger = eng.readSelfLedger(key);
    if (ledger.ledgerError) {
      eng.l205BlockedReason = `L205 本地账本异常：${ledger.ledgerError}`;
      return;
    }
    if (ledger.hasUnknownBinding) {
      eng.l205BlockedReason = 'L205 阻断：存在原 Binance 账户不明的实盘循环贷持仓或委托';
      return;
    }

    // 优先通过 binance.account() 强校验真实账户 UID + 持仓 + 挂单（P1-6 / P1-7）
    if (typeof eng.binance.account === 'function') {
      const snap = await eng.hedger.readBoundAccount(signal);
      if (abortedRestore()) return;
      if (eng.hedger.activeInFlightCount() > 0) return;
      let remoteShort = '0';
      for (const row of snap.positions) {
        if (row.symbol.toUpperCase() !== APYX_HEDGE_SYMBOL) continue;
        if (row.side === 'long' && !isZero(row.quantity)) {
          eng.l205BlockedReason = `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${row.quantity}`;
          return;
        }
        if (row.side === 'short') remoteShort = add(remoteShort, row.quantity);
      }
      const diff = cmp(remoteShort, ledger.ownNetShort);
      if (diff !== 0) {
        eng.l205BlockedReason = diff < 0
          ? `L205 冲突：Binance ${APYX_HEDGE_SYMBOL} 实际空仓（${remoteShort}）低于本模块账本（${ledger.ownNetShort}）（疑似 ADL 减仓或外部平仓）`
          : `L205 冲突：Binance ${APYX_HEDGE_SYMBOL} 实际空仓（${remoteShort}）超出本模块账本（${ledger.ownNetShort}）`;
        return;
      }
      const extOpen = snap.openOrders.filter(o => o.symbol.toUpperCase() === APYX_HEDGE_SYMBOL);
      if (extOpen.length > 0) {
        eng.l205BlockedReason = `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 挂单或条件单`;
        return;
      }
      eng.l205BlockedReason = null;
      return;
    }

    if (eng.binance.nativePositions) {
      const posSnap = await eng.binance.nativePositions(eng.binanceBinding, { symbols: [APYX_HEDGE_SYMBOL], signal });
      if (abortedRestore()) return;
      if (eng.hedger.activeInFlightCount() > 0) return;
      let remoteShort = '0';
      for (const row of posSnap.positions) {
        if (row.symbol.toUpperCase() !== APYX_HEDGE_SYMBOL) continue;
        if (row.side === 'long' && !isZero(row.quantity)) {
          eng.l205BlockedReason = `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${row.quantity}`;
          return;
        }
        if (row.side === 'short') remoteShort = add(remoteShort, row.quantity);
      }
      if (cmp(remoteShort, ledger.ownNetShort) !== 0) {
        eng.l205BlockedReason = `L205 冲突：Binance ${APYX_HEDGE_SYMBOL} 实际空仓（${remoteShort}）与本模块账本（${ledger.ownNetShort}）不一致`;
        return;
      }
    }
    if (eng.binance.allOpenOrderSymbols) {
      const openSyms = await eng.binance.allOpenOrderSymbols(eng.binanceBinding, { signal });
      if (abortedRestore()) return;
      if (eng.hedger.activeInFlightCount() > 0) return;
      if (openSyms.some(s => s.toUpperCase() === APYX_HEDGE_SYMBOL)) {
        eng.l205BlockedReason = `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 挂单或条件单`;
        return;
      }
    }
    eng.l205BlockedReason = null;
  } catch (error) {
    if (abortedRestore()) return;
    eng.l205BlockedReason = `L205 隔离核验读取失败（fail-closed）：${sanitizeFlashLoopError(error)}`;
  }
}

/**
 * 纯只读 L205 隔离核验（供 liveTestPreview 预检使用）：
 * - 不入对冲串行队列（queued: false）、不写 eng.l205BlockedReason / eng.lastL205CheckAt、不写 SQLite、不触发告警。
 */
export async function checkL205StatusReadOnly(eng: FlashLoopEngineHost, signal: AbortSignal): Promise<string | null> {
  if (!eng.hedgeActiveForCurrentConfig('live')) return null;
  if (!eng.binance || !eng.binanceBinding) {
    return '未配置 Binance 执行账户（需先启用 oil 的 Binance 账户）';
  }
  const key = hedgeAccountKey(eng.binanceBinding);
  if (!key) return 'Binance 执行账户绑定无效';

  try {
    if (eng.l205Coordinator) {
      const res = await eng.l205Coordinator.verifyAccount({
        engineId: 'flash_loop',
        binance: eng.binance,
        binding: eng.binanceBinding,
        signal,
        queued: false,
        extraExternal: {
          readLocalL205: eng.readLocalL205,
          peerBusySymbols: eng.peerBusySymbols,
        },
        selfLedgerFallback: eng.readSelfLedger(key),
      });
      if (res.status === 'busy_inflight') {
        return eng.l205BlockedReason ?? 'L205 同账户对冲正在进行中，请稍后重试预检';
      }
      if (res.status === 'blocked') {
        return res.reason ?? 'L205 共享子账本核验未通过';
      }
      const degraded = eng.l205Coordinator.degradedReason('flash_loop', key);
      return degraded ?? null;
    }

    if (eng.readLocalL205) {
      const hit = eng.readLocalL205().get(APYX_HEDGE_SYMBOL);
      if (hit) return `L205 本地冲突：${hit}`;
    }
    if (eng.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
      return `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被 Apyx CoW 或其他模块占用`;
    }
    if (eng.hedger.activeInFlightCount() > 0) {
      return eng.l205BlockedReason ?? 'L205 对冲正在进行中，请稍后重试预检';
    }
    const ledger = eng.readSelfLedger(key);
    if (ledger.ledgerError) return `L205 本地账本异常：${ledger.ledgerError}`;
    if (ledger.hasUnknownBinding) return 'L205 阻断：存在原 Binance 账户不明的实盘循环贷持仓或委托';

    if (typeof eng.binance.account === 'function') {
      const snap = await eng.binance.account(eng.binanceBinding, [APYX_HEDGE_SYMBOL], { signal });
      if (snap.venue !== 'binance' || snap.accountId !== eng.binanceBinding.accountId) {
        return 'Binance 返回的真实账户与原绑定不一致';
      }
      if (eng.hedger.activeInFlightCount() > 0) {
        return eng.l205BlockedReason ?? 'L205 对冲正在进行中，请稍后重试预检';
      }
      let remoteShort = '0';
      for (const row of snap.positions) {
        if (row.symbol.toUpperCase() !== APYX_HEDGE_SYMBOL) continue;
        if (row.side === 'long' && !isZero(row.quantity)) {
          return `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${row.quantity}`;
        }
        if (row.side === 'short') remoteShort = add(remoteShort, row.quantity);
      }
      const diff = cmp(remoteShort, ledger.ownNetShort);
      if (diff !== 0) {
        return diff < 0
          ? `L205 冲突：Binance ${APYX_HEDGE_SYMBOL} 实际空仓（${remoteShort}）低于本模块账本（${ledger.ownNetShort}）（疑似 ADL 减仓或外部平仓）`
          : `L205 冲突：Binance ${APYX_HEDGE_SYMBOL} 实际空仓（${remoteShort}）超出本模块账本（${ledger.ownNetShort}）`;
      }
      const extOpen = snap.openOrders.filter(o => o.symbol.toUpperCase() === APYX_HEDGE_SYMBOL);
      if (extOpen.length > 0) {
        return `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 挂单或条件单`;
      }
      return null;
    }

    if (eng.binance.nativePositions) {
      const posSnap = await eng.binance.nativePositions(eng.binanceBinding, { symbols: [APYX_HEDGE_SYMBOL], signal });
      if (eng.hedger.activeInFlightCount() > 0) {
        return eng.l205BlockedReason ?? 'L205 对冲正在进行中，请稍后重试预检';
      }
      let remoteShort = '0';
      for (const row of posSnap.positions) {
        if (row.symbol.toUpperCase() !== APYX_HEDGE_SYMBOL) continue;
        if (row.side === 'long' && !isZero(row.quantity)) {
          return `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${row.quantity}`;
        }
        if (row.side === 'short') remoteShort = add(remoteShort, row.quantity);
      }
      if (cmp(remoteShort, ledger.ownNetShort) !== 0) {
        return `L205 冲突：Binance ${APYX_HEDGE_SYMBOL} 实际空仓（${remoteShort}）与本模块账本（${ledger.ownNetShort}）不一致`;
      }
    }
    if (eng.binance.allOpenOrderSymbols) {
      const openSyms = await eng.binance.allOpenOrderSymbols(eng.binanceBinding, { signal });
      if (eng.hedger.activeInFlightCount() > 0) {
        return eng.l205BlockedReason ?? 'L205 对冲正在进行中，请稍后重试预检';
      }
      if (openSyms.some(s => s.toUpperCase() === APYX_HEDGE_SYMBOL)) {
        return `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 挂单或条件单`;
      }
    }
    return null;
  } catch (error) {
    return `L205 隔离核验读取失败（fail-closed）：${sanitizeFlashLoopError(error)}`;
  }
}

export async function readFreshLatestBlockNumber(
  eng: FlashLoopEngineHost,
  rpc: RpcClient,
  fallback: number,
  allowLowerForHeal = false,
): Promise<number> {
  try {
    const blockReplies = await rpc.batch([{ method: 'eth_getBlockByNumber', params: ['latest', false] }]);
    const rawBlock = blockReplies[0]?.ok ? blockReplies[0].result as { number?: unknown; timestamp?: unknown } | null : null;
    if (rawBlock && typeof rawBlock === 'object') {
      const n = parseHexBigInt(rawBlock.number);
      if (n !== null && n > 0n && n <= BigInt(Number.MAX_SAFE_INTEGER)) {
        const num = Number(n);
        const tsSec = parseHexBigInt(rawBlock.timestamp);
        const tsMs = tsSec !== null && tsSec > 0n && tsSec <= BigInt(Number.MAX_SAFE_INTEGER) / 1000n
          ? Number(tsSec) * 1000
          : null;
        const nowMs = eng.now();
        const prevHttp = eng.lastVerifiedHttpBlock;
        const seenHeight = allowLowerForHeal ? 0 : (prevHttp?.blockNumber ?? 0);
        const maxHeight = prevHttp
          ? prevHttp.blockNumber + Math.ceil(Math.max(0, nowMs - prevHttp.observedAtMs) / 12_000) + MAX_RPC_HEAD_JUMP_BLOCKS
          : undefined;
        if (tsMs === null || !vaultHeadIsCurrent(num, tsMs, nowMs, seenHeight, maxHeight)) {
          eng.log(`实时区块读取返回缺失/过期/滞后/跳变块高（#${num}），已拒绝（禁止回退无时间戳 eth_blockNumber）`);
          return fallback;
        }
        if (allowLowerForHeal && prevHttp && prevHttp.blockNumber - num > MAX_RPC_HEAD_JUMP_BLOCKS) {
          return num;
        }
        if (!eng.recordVerifiedHttpBlock(num, nowMs)) {
          return fallback;
        }
        if (eng.lastBlockNumber === null || num > eng.lastBlockNumber) {
          eng.lastBlockNumber = num;
        }
        return num;
      }
    }
  } catch {
    // fall back to caller-known blockNumber
  }
  return fallback;
}

// ---- Wallet Setup & Owner Calldata ----

export function setupWallet(eng: FlashLoopEngineHost, body: unknown): Promise<FlashLoopStateView> {
  return bindWallet(eng, body, false);
}

export function rotateOperator(eng: FlashLoopEngineHost, body: unknown): Promise<FlashLoopStateView> {
  return bindWallet(eng, body, true);
}

function requireRotationWalletOnDisk(eng: FlashLoopEngineHost): FlashLoopWalletFile {
  if (!eng.wallet) throw new ContractError(409, 'wallet_missing', '请先绑定循环贷金库');
  const disk = eng.ensureWalletOnDisk(eng.wallet);
  if (!disk) throw new ContractError(409, 'wallet_changed', '磁盘上的循环贷钱包文件已吊销');
  if (!isDeepStrictEqual(disk, eng.wallet)) {
    purgeRevokedWalletMemory(eng, '磁盘上的循环贷钱包配置已变化，须重新核对原绑定');
    throw new ContractError(409, 'wallet_changed', '磁盘上的循环贷钱包配置已变化，请重新核对绑定');
  }
  return disk;
}

function requireRotationWallet(eng: FlashLoopEngineHost): FlashLoopWalletFile {
  const disk = requireRotationWalletOnDisk(eng);
  if (eng.closed || eng.draining || eng.status === 'running' || eng.status === 'paused' || eng.pendingAutoResume
      || eng.maintenanceInFlight || eng.bootRecoveryPromise || eng.blockEvalInFlight || eng.pendingHalts.size
      || eng.inFlightCommands.size || eng.hedger.activeInFlightCount()) {
    throw new ContractError(409, 'engine_busy', '请先停止循环贷执行、取消自动恢复，并等待当前核对与写入完成');
  }
  if (eng.store.listPendingTxs('live').length || eng.store.listTipConfirmedTxs('live').length
      || eng.store.listUnsettledHedges().some(h => h.mode === 'live')) {
    throw new ContractError(409, 'unsettled_writes', '仍有待结清的循环贷交易或 STRC 对冲，请核清后再更换');
  }
  for (const pos of eng.store.listActivePositions('live')) {
    const open = pos.openTxHash ? eng.store.getTxByHash(pos.openTxHash) : null;
    if (pos.status !== 'hedged' || !eng.positionBelongsToMarket(pos, disk.vaultAddress, disk.marketId)
        || open?.kind !== 'open' || open.mode !== 'live' || open.positionId !== pos.id || open.status !== 'confirmed'
        || open.finalityState !== 'finalized' || !open.blockHash || open.blockHash !== open.finalizedBlockHash
        || lower(open.walletAddress ?? '') !== disk.vaultAddress) {
      throw new ContractError(409, 'unsettled_position', '仅允许保留已终局、已完成对冲且归属当前金库及市场的循环贷持仓');
    }
  }
  return disk;
}

function bindWallet(eng: FlashLoopEngineHost, body: unknown, rotate: boolean): Promise<FlashLoopStateView> {
  return eng.enqueueLifecycle(async () => {
    if (eng.mode === 'live' && eng.status === 'running') {
      throw new ContractError(409, 'live_running', '循环贷实盘运行中禁止更换热钱包，请先停止实盘');
    }
    if (!rotate && eng.wallet) {
      const diskWallet = eng.ensureWalletOnDisk(eng.wallet);
      if (diskWallet) {
        throw new ContractError(409, 'wallet_exists', '已配置循环贷金库，如需更换请先移除当前配置');
      }
    }
    if (!rotate) {
      let existingDisk: FlashLoopWalletFile | null = null;
      try {
        existingDisk = readFlashLoopWallet(eng.dataDir);
      } catch {
        existingDisk = null;
      }
      if (existingDisk) {
        throw new ContractError(409, 'wallet_exists', '磁盘已存在其他循环贷金库配置，请先核对或移除后再绑定');
      }
    }
    const before = rotate ? requireRotationWallet(eng) : null;
    const candidate = before ? walletWithRotatedOperator(before, body) : null;
    const parsed = parseFlashLoopWalletSetup(candidate ?? body, eng.otherWallets());
    if (candidate) parsed.wallet = candidate;
    if (!rotate) {
      const foreign = eng.findForeignLiveState(lower(parsed.vaultAddress));
      if (foreign.foreignPosCount > 0 || foreign.foreignTxCount > 0 || foreign.foreignHedgeCount > 0) {
        throw new ContractError(409, 'active_live_state', '数据库存在归属其他循环贷金库的未平仓实盘持仓、在途交易或未结清对冲单，禁止直接绑定新金库或覆盖磁盘旧钱包文件');
      }
    }

    if (!rotate && parsed.wallet.wsRpcUrl) {
      await verifyWsMainnetChainId(eng, parsed.wallet.wsRpcUrl, eng.ioStopCtrl.signal);
    }

    // 在首次读取链上前清空旧水位与旧故障转移缓存，保留本次探测出的故障节点冷却态
    if (!rotate) eng.resetBlockHeightState();
    const rpc = eng.createExecutionRpc(parsed.wallet, eng.ioStopCtrl.signal);
    let preOnchain: FlashLoopOnchainStatus | null = null;
    let preError: string | null = null;
    eng.rotatingOperator = rotate;
    try {
      if (before) await checkRotationNonce(rpc, flashLoopOperatorAddress(before));
      preOnchain = (await readBoundFlashLoopVault(eng, rpc, parsed.wallet, false)).live;
    } catch (error) {
      if (rotate && error instanceof ContractError) throw error;
      preError = sanitizeFlashLoopError(error);
    } finally {
      eng.rotatingOperator = false;
      if (before && !isDeepStrictEqual(requireRotationWallet(eng), before)) throw new ContractError(409, 'wallet_changed', '核验期间原钱包文件已变化');
    }
    if (eng.closed || eng.draining) {
      throw new ContractError(409, 'engine_stopped', '服务正在停机，已中止循环贷金库绑定');
    }

    if (!preOnchain) {
      throw new ContractError(502, 'rpc_unavailable', `绑定通用循环贷金库须先核对链上指纹与角色：${preError ?? 'RPC 读取失败'}`);
    }
    if (preOnchain.codeMissing) {
      throw new ContractError(409, 'vault_code_missing', preOnchain.error ?? '目标地址尚未部署合约代码');
    }
    if (preOnchain.codeHashMismatch || !preOnchain.codeVerified) {
      throw new ContractError(409, 'vault_code_mismatch', preOnchain.error ?? '金库链上合约代码指纹与 expectedCodeHash 不一致');
    }
    if (preOnchain.stateReadUnauthorized) {
      throw new ContractError(409, 'operator_mismatch', preOnchain.error ?? '金库拒绝当前 Operator 读取 getState()，请核对 Operator 私钥');
    }
    if (!preOnchain.vaultState) {
      throw new ContractError(502, 'rpc_incomplete', preOnchain.error ?? '未能完整读取循环贷金库链上状态');
    }
    if (!preOnchain.marketMatches) {
      throw new ContractError(409, 'market_mismatch', preOnchain.error ?? '金库链上 Morpho 市场参数与 apyUSD/USDC 预期不一致');
    }
    if (lower(preOnchain.vaultState.owner) !== parsed.expectedOwner) {
      throw new ContractError(409, 'owner_mismatch', `链上金库 Owner（${preOnchain.vaultState.owner}）与期望冷钱包（${parsed.expectedOwner}）不一致`);
    }
    if (!preOnchain.operatorMatches) {
      throw new ContractError(409, 'operator_mismatch', `链上金库 Operator（${preOnchain.vaultState.operator}）与当前热钱包（${parsed.operatorAddress}）不一致`);
    }
    if (!preOnchain.ownerSeparationOk) {
      throw new ContractError(409, 'wallet_confusion', '冷热分权拦截：链上金库 Owner 与 Operator 或 Vault 重合');
    }
    if (lower(preOnchain.vaultState.pendingOwner) !== ZERO_ADDR_LOWER) {
      throw new ContractError(409, 'pending_owner', '金库存在未清零的待接管 pendingOwner，拒绝绑定');
    }
    if (preOnchain.error) {
      throw new ContractError(502, 'rpc_incomplete', preOnchain.error);
    }

    parseFlashLoopWalletSetup(parsed.wallet, eng.otherWallets());
    if (before && !isDeepStrictEqual(requireRotationWalletOnDisk(eng), before)) throw new ContractError(409, 'wallet_changed', '核验期间原钱包文件已变化');
    writeFlashLoopWallet(eng.dataDir, parsed.wallet);
    if (rotate) {
      eng.receiptSearches.clear();
      eng.store.clearAllReceiptSearches();
    }
    const boundAt = eng.now();
    eng.vaultSeenHeight.set(vaultHeightKey(eng, parsed.wallet), { height: preOnchain.blockNumber, observedAtMs: boundAt });
    eng.recordVerifiedHttpBlock(preOnchain.blockNumber, boundAt);
    eng.lastBlockNumber = preOnchain.blockNumber;
    eng.walletEpoch++;
    eng.wallet = parsed.wallet;
    eng.clearLiveAutoResumeIfAny();
    eng.walletError = null;
    eng.onchainStatus = preOnchain;
    eng.onchainError = preOnchain.error;
    eng.latestQuote = null;
    eng.lastWalletPollAt = eng.now();
    eng.bootRecovered = false;
    eng.bootRecoveryError = null;
    eng.bootRecoveryPromise = null;
    if (eng.status === 'running') {
      eng.startBlockWatcher();
    } else {
      eng.watcherStatus = idleWatcherStatus(eng.resolveEffectiveWsUrl() !== null);
    }
    eng.onAlert?.('apyx-progress', `【Apyx 循环贷金库已绑定】金库 ${parsed.vaultAddress.slice(0, 6)}…${parsed.vaultAddress.slice(-4)} / Operator ${parsed.operatorAddress.slice(0, 6)}…${parsed.operatorAddress.slice(-4)}`);
    return eng.stateView();
  });
}

function assertLiveIdleForWalletMutation(eng: FlashLoopEngineHost, message: string): void {
  if (
    (eng.mode === 'live' && (eng.status === 'running' || eng.status === 'paused'))
    || eng.pendingAutoResume?.intent.mode === 'live'
    || eng.inFlightLiveTestOpenCount > 0
    || eng.liveTestOpenAbortCtrls.size > 0
  ) {
    throw new ContractError(409, 'live_running', message);
  }
}

export async function updateWalletRpc(eng: FlashLoopEngineHost, body: unknown): Promise<FlashLoopStateView> {
  return eng.enqueueLifecycle(async () => {
    if (eng.closed || eng.draining || eng.ioStopCtrl.signal.aborted) {
      throw new ContractError(409, 'engine_stopped', '服务正在停机，已中止修改循环贷 RPC 配置');
    }
    assertLiveIdleForWalletMutation(eng, '循环贷实盘运行、暂停或存在在途手动实盘开仓期间禁止修改 RPC 或适配器地址，请先停止实盘');
    if (!eng.wallet) throw new ContractError(409, 'wallet_missing', '尚未配置循环贷金库');
    const startWalletEpoch = eng.walletEpoch;
    const liveWallet = eng.ensureWalletOnDisk(eng.wallet);
    if (!liveWallet) throw new ContractError(409, 'wallet_revoked', '磁盘热钱包已吊销（L207）');
    const parsed = parseFlashLoopWalletRpc(body);
    const nextWallet: FlashLoopWalletFile = {
      operatorPrivateKey: liveWallet.operatorPrivateKey,
      vaultAddress: liveWallet.vaultAddress,
      expectedOwner: liveWallet.expectedOwner,
      expectedCodeHash: liveWallet.expectedCodeHash,
      marketId: liveWallet.marketId,
      ...(liveWallet.flashbotsIdentityKey ? { flashbotsIdentityKey: liveWallet.flashbotsIdentityKey } : {}),
      ...(parsed.hasRpcUrl ? (parsed.rpcUrl ? { rpcUrl: parsed.rpcUrl } : {}) : (liveWallet.rpcUrl ? { rpcUrl: liveWallet.rpcUrl } : {})),
      ...(parsed.hasRpcUrls ? (parsed.rpcUrls && parsed.rpcUrls.length > 0 ? { rpcUrls: parsed.rpcUrls } : {}) : (liveWallet.rpcUrls && liveWallet.rpcUrls.length > 0 ? { rpcUrls: liveWallet.rpcUrls } : {})),
      ...(parsed.hasWsRpcUrl ? (parsed.wsRpcUrl ? { wsRpcUrl: parsed.wsRpcUrl } : {}) : (liveWallet.wsRpcUrl ? { wsRpcUrl: liveWallet.wsRpcUrl } : {})),
      ...(parsed.hasAdapterAddress ? (parsed.adapterAddress ? { adapterAddress: parsed.adapterAddress } : {}) : (liveWallet.adapterAddress ? { adapterAddress: liveWallet.adapterAddress } : {})),
    };
    // P1-7 + P2-1：校验新配置全部 RPC peer 均返回以太坊主网 eth_chainId === '0x1'，严禁将测试网/错误链节点写入故障转移池
    if (parsed.hasRpcUrl || parsed.hasRpcUrls) {
      const peerUrls = resolveFlashLoopRpcUrls(nextWallet, eng.configState.config.rpcUrls);
      await verifyRpcUrlsMainnetChainId(eng, peerUrls, eng.ioStopCtrl.signal);
    }
    if (parsed.hasWsRpcUrl && nextWallet.wsRpcUrl) {
      await verifyWsMainnetChainId(eng, nextWallet.wsRpcUrl, eng.ioStopCtrl.signal);
    }
    // P1-1 / L207：跨异步 RPC 校验后写盘前同步复核停机、实盘运行态、钱包代次及磁盘热钱包存在性，防止已吊销钱包复活写回
    if (eng.closed || eng.draining || eng.ioStopCtrl.signal.aborted) {
      throw new ContractError(409, 'engine_stopped', '服务正在停机，已中止写入循环贷 RPC 配置');
    }
    assertLiveIdleForWalletMutation(eng, '校验期间循环贷实盘已进入运行态或存在在途手动实盘开仓，已中止写入 RPC 配置');
    if (!eng.wallet || eng.walletEpoch !== startWalletEpoch) {
      throw new ContractError(409, 'wallet_changed', '校验期间循环贷金库钱包配置已变化或已移除，已取消写入');
    }
    const currentDiskWallet = eng.ensureWalletOnDisk(liveWallet);
    if (!currentDiskWallet) {
      throw new ContractError(409, 'wallet_revoked', '校验期间磁盘热钱包已吊销（L207），已取消写入');
    }
    if (!isDeepStrictEqual(currentDiskWallet, liveWallet)) {
      throw new ContractError(409, 'wallet_changed', '校验期间磁盘热钱包配置已变化，请重新提交 RPC 修改');
    }
    writeFlashLoopWallet(eng.dataDir, nextWallet);
    eng.wallet = nextWallet;
    eng.walletEpoch++;
    // P2-1 / L089：先停旧 WS watcher 再清空块高/高水位/旧链上状态，防止刷新 await 期间旧 WS 帧把污染块高写回
    eng.stopBlockWatcher();
    eng.resetBlockHeightState(true);
    await eng.refreshWalletOnchainState(eng.ioStopCtrl.signal, true);
    if (eng.status === 'running') {
      eng.startBlockWatcher();
    } else {
      eng.watcherStatus = idleWatcherStatus(eng.resolveEffectiveWsUrl() !== null);
    }
    return eng.stateView();
  });
}

export async function resetWallet(eng: FlashLoopEngineHost, body: unknown): Promise<FlashLoopStateView> {
  return eng.enqueueLifecycle(async () => {
    assertLiveIdleForWalletMutation(eng, '请先停止循环贷实盘再移除金库配置');
    if (
      eng.store.listActivePositions('live').length > 0
      || eng.store.listPendingTxs('live').length > 0
      || eng.store.listTipConfirmedTxs('live').length > 0
      || eng.store.listUnsettledHedges().some(h => h.mode === 'live')
      || eng.hedger.activeInFlightCount() > 0
    ) {
      throw new ContractError(409, 'active_live_state', '存在未平仓实盘持仓、在途或未终局链上交易、未结清实盘 STRC 对冲单或在途对冲请求，禁止移除钱包配置');
    }
    if (!eng.wallet) throw new ContractError(409, 'wallet_missing', '当前未配置循环贷金库');
    // P1-D2（L207）：移除磁盘热钱包前先核对磁盘文件未被吊销或替换为新钱包，禁止按旧地址误删磁盘新钱包
    const diskWallet = eng.ensureWalletOnDisk(eng.wallet);
    if (!diskWallet) {
      throw new ContractError(409, 'wallet_revoked', '磁盘循环贷热钱包已吊销或被替换（L207），拒绝按旧地址删除磁盘文件');
    }
    const vaultAddr = flashLoopVaultAddress(diskWallet);
    const opAddr = flashLoopOperatorAddress(diskWallet);
    const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
    const confirm = typeof raw.confirm === 'string' ? lower(raw.confirm.trim()) : '';
    if (confirm !== vaultAddr && confirm !== opAddr) {
      throw new ContractError(400, 'confirm_mismatch', '确认地址须为当前循环贷金库地址或 Operator 地址');
    }
    removeFlashLoopWallet(eng.dataDir);
    eng.wallet = null;
    eng.clearLiveAutoResumeIfAny();
    eng.walletError = null;
    eng.onchainStatus = null;
    eng.onchainError = null;
    eng.latestQuote = null;
    eng.resetBlockHeightState();
    eng.lastWalletPollAt = 0;
    eng.walletEpoch++;
    eng.bootRecovered = false;
    eng.bootRecoveryError = null;
    if (eng.status === 'running') {
      eng.startBlockWatcher();
    } else {
      eng.stopBlockWatcher();
    }
    return eng.stateView();
  });
}

export async function ownerCalldata(eng: FlashLoopEngineHost, body: unknown): Promise<FlashLoopOwnerCalldataReply> {
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
  if (!eng.wallet) throw new ContractError(409, 'wallet_missing', '请先绑定循环贷金库');
  // P1-D2（L207）：生成冷钱包 calldata 前先核对磁盘热钱包未被吊销或替换
  const startEpoch = eng.walletEpoch;
  const wallet = eng.ensureWalletOnDisk(eng.wallet);
  if (!wallet) throw new ContractError(409, 'wallet_revoked', '磁盘循环贷热钱包已吊销或更换（L207），禁止生成冷钱包载荷');
  const vaultAddr = flashLoopVaultAddress(wallet);
  if (raw?.vaultAddress !== undefined && (typeof raw.vaultAddress !== 'string' || lower(raw.vaultAddress.trim()) !== vaultAddr)) {
    throw new ContractError(409, 'vault_mismatch', '交易目标与当前绑定循环贷金库不一致');
  }
  const rpc = eng.createExecutionRpc(wallet, eng.ioStopCtrl.signal);
  const { live } = await readBoundFlashLoopVault(eng, rpc, wallet);
  if (eng.closed || eng.walletEpoch !== startEpoch || !eng.wallet || !eng.ensureWalletOnDisk(wallet)) {
    throw new ContractError(409, 'wallet_changed', '核验期间磁盘热钱包已吊销或更换');
  }
  if (!live.codeVerified) {
    throw new ContractError(409, 'vault_code_mismatch', live.error ?? '无法核实循环贷金库字节码指纹');
  }
  const boundMarket = findFlashLoopMarketById(flashLoopMarketId(wallet))
    ?? (live.vaultState?.marketId ? findFlashLoopMarketById(live.vaultState.marketId) : null)
    ?? getFlashLoopMarket(eng.configState.config.marketKey ?? 'apyusd-usdc');
  const reply = buildFlashLoopOwnerCalldata(body, {
    vaultAddress: vaultAddr,
    operatorAddress: flashLoopOperatorAddress(wallet),
    marketLltv: live.vaultState?.lltv ?? BigInt(boundMarket.lltvBps) * 10n ** 14n,
    loanDecimals: boundMarket.loanDecimals,
    loanSymbol: boundMarket.loanSymbol,
    loanToken: boundMarket.loanToken,
    adapterAddress: wallet.adapterAddress ?? null,
  });
  const recovery = isFlashLoopRecoveryAction({
    action: reply.action,
    newOperator: raw?.newOperator,
    allowed: raw?.allowed,
    newBudget: raw?.newBudget,
    newBudgetRaw: raw?.newBudgetRaw,
  });
  if (recovery) {
    if (!live.stateReadUnauthorized) {
      if (!live.marketMatches) {
        throw new ContractError(409, 'market_mismatch', live.error ?? '金库链上 Morpho 市场参数与预期不一致');
      }
      if (!live.ownerSeparationOk) {
        throw new ContractError(409, 'wallet_confusion', '金库冷热所有权尚未核实');
      }
    }
    return reply;
  }
  if (live.stateReadUnauthorized || !live.operatorMatches) {
    throw new ContractError(409, 'operator_mismatch', live.error ?? '链上金库 Operator 与当前热钱包不一致');
  }
  if (!live.vaultState) {
    throw new ContractError(502, 'rpc_incomplete', live.error ?? '未能读取完整金库状态');
  }
  if (!live.marketMatches) {
    throw new ContractError(409, 'market_mismatch', live.error ?? '金库链上 Morpho 市场参数与预期不一致');
  }
  if (lower(live.vaultState.owner) !== flashLoopExpectedOwner(wallet)) {
    throw new ContractError(409, 'owner_mismatch', '链上金库 Owner 与预期冷钱包不一致');
  }
  if (!live.ownerSeparationOk) {
    throw new ContractError(409, 'wallet_confusion', '金库冷热角色冲突');
  }
  if (lower(live.vaultState.pendingOwner) !== ZERO_ADDR_LOWER) {
    throw new ContractError(409, 'pending_owner', '金库待接管地址须先清零');
  }
  if (live.error) {
    throw new ContractError(502, 'rpc_incomplete', live.error);
  }
  if (live.vaultState.paused && (reply.action === 'depositUsdc' || reply.action === 'depositApxUsd')) {
    throw new ContractError(409, 'vault_paused', '暂停期间停止向金库转入资金');
  }
  return reply;
}

// ---- UnlockReceipt Tracking ----

export async function trackUnlockReceipt(eng: FlashLoopEngineHost, body: unknown, signal?: AbortSignal): Promise<FlashLoopStateView> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  const tokenIdBig = parseOptionalRawUint(raw.tokenId, 'tokenId', true);
  if (tokenIdBig === undefined) {
    throw new ContractError(400, 'invalid_token_id', 'tokenId 须为非负整数');
  }
  const tokenId = tokenIdBig.toString();
  const apyShares = parseOptionalRawUint(raw.apyShares, 'apyShares', true)?.toString() ?? '0';
  const claimTxHash = typeof raw.claimTxHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(raw.claimTxHash.trim())
    ? raw.claimTxHash.trim().toLowerCase()
    : null;

  const reqSignal = anySignal([signal, eng.ioStopCtrl.signal], 15_000);
  await queryAndUpsertUnlock(eng, tokenId, apyShares, claimTxHash, reqSignal, true);
  return eng.stateView();
}

async function queryAndUpsertUnlock(eng: FlashLoopEngineHost,
  tokenId: string,
  apyShares: string,
  claimTxHash: string | null,
  signal: AbortSignal,
  throwOnError: boolean,
): Promise<FlashLoopUnlockRecord | null> {
  const rpc = eng.createExecutionRpc(eng.wallet, signal);
  const idWord = encodeUint256(BigInt(tokenId));
  try {
    const replies = await rpc.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_call', params: [{ to: UNLOCK_RECEIPT_LOWER, data: encodeCall(UNLOCK_OWNER_OF_SEL, [idWord]) }, 'latest'] },
      { method: 'eth_call', params: [{ to: UNLOCK_RECEIPT_LOWER, data: encodeCall(UNLOCK_GET_RECEIPT_SEL, [idWord]) }, 'latest'] },
      { method: 'eth_call', params: [{ to: UNLOCK_RECEIPT_LOWER, data: encodeCall(UNLOCK_PREVIEW_CLAIM_SEL, [idWord]) }, 'latest'] },
      { method: 'eth_call', params: [{ to: UNLOCK_RECEIPT_LOWER, data: encodeCall(UNLOCK_IS_CLAIMABLE_SEL, [idWord]) }, 'latest'] },
    ]);
    const rChain = replies[0]!;
    const rOwner = replies[1]!;
    const rReceipt = replies[2]!;
    const rPreview = replies[3]!;
    const rClaimable = replies[4]!;
    if (!rChain.ok) throw rChain.error;
    const chainId = parseHexBigInt(rChain.result);
    if (chainId !== ETH_MAINNET_CHAIN_ID) {
      throw new ContractError(409, 'wrong_chain', '非以太坊主网节点，拒绝查询 UnlockReceipt');
    }

    const existing = eng.store.getUnlock(tokenId);
    const nowMs = eng.now();

    // P2-4：严格区分合约确定性 revert（凭证已销毁）与瞬态节点 RPC 错误（限流/超时/5xx/剪枝），防误标 claimed
    if (!rOwner.ok) {
      if (!isDeterministicContractRevert(rOwner.error)) {
        throw new ContractError(502, 'rpc_failed', `查询 UnlockReceipt #${tokenId} 所有权节点异常：${sanitizeFlashLoopError(rOwner.error)}`);
      }
      if (!existing) {
        throw new ContractError(404, 'unlock_not_found', `未找到有效的 UnlockReceipt #${tokenId}（不存在或已提取）`);
      }
      const receiptAlsoReverted = !rReceipt.ok && isDeterministicContractRevert(rReceipt.error);
      let confirmedRevert = receiptAlsoReverted;
      if (!confirmedRevert) {
        const confirmReplies = await rpc.batch([
          { method: 'eth_call', params: [{ to: UNLOCK_RECEIPT_LOWER, data: encodeCall(UNLOCK_OWNER_OF_SEL, [idWord]) }, 'latest'] },
        ]);
        const rConfirm = confirmReplies[0];
        confirmedRevert = Boolean(rConfirm && !rConfirm.ok && isDeterministicContractRevert(rConfirm.error));
      }
      if (!confirmedRevert) {
        throw new ContractError(502, 'rpc_failed', `UnlockReceipt #${tokenId} 所有权二次复核未确认销毁，暂保留原状态`);
      }
      return eng.store.upsertUnlock({
        ...existing,
        isClaimable: false,
        status: 'claimed',
        claimTxHash: claimTxHash ?? existing.claimTxHash,
        updatedAt: nowMs,
      });
    }
    if (typeof rOwner.result !== 'string' || rOwner.result.length < 66) {
      throw new ContractError(502, 'rpc_failed', `UnlockReceipt #${tokenId} ownerOf 返回数据异常`);
    }

    const ownerAddr = decodeAddress(rOwner.result, 0);
    const allowedOwners = new Set<string>();
    const configuredVault = eng.vaultAddress();
    if (configuredVault) allowedOwners.add(configuredVault);
    if (eng.wallet) allowedOwners.add(flashLoopExpectedOwner(eng.wallet));
    if (existing?.vaultAddress) allowedOwners.add(lower(existing.vaultAddress));
    if (allowedOwners.size > 0 && !allowedOwners.has(ownerAddr)) {
      throw new ContractError(409, 'unlock_owner_mismatch', `UnlockReceipt #${tokenId} 归属 ${ownerAddr}，不属于当前冷钱包 Owner 或循环贷金库`);
    }

    if (!rReceipt.ok || typeof rReceipt.result !== 'string' || rReceipt.result.length < 2 + 4 * 64) {
      throw new ContractError(502, 'rpc_failed', `读取 UnlockReceipt #${tokenId} 详情失败`);
    }
    const netApxAssets = decodeUint256(rReceipt.result, 0).toString();
    const feeInAssets = decodeUint256(rReceipt.result, 1).toString();
    const createdAtSec = Number(decodeUint256(rReceipt.result, 2));
    const claimableAtSec = Number(decodeUint256(rReceipt.result, 3));
    const previewClaimAssets = rPreview.ok && typeof rPreview.result === 'string' && rPreview.result.length >= 66
      ? decodeUint256(rPreview.result, 0).toString()
      : netApxAssets;
    const isClaimable = rClaimable.ok && typeof rClaimable.result === 'string' && rClaimable.result.length >= 66
      ? decodeUint256(rClaimable.result, 0) !== 0n
      : nowMs >= claimableAtSec * 1000;
    const status: FlashLoopUnlockStatus = isClaimable ? 'claimable' : 'locked';

    return eng.store.upsertUnlock({
      tokenId,
      vaultAddress: ownerAddr,
      apyShares: apyShares !== '0' ? apyShares : (existing?.apyShares ?? '0'),
      netApxAssets,
      feeInAssets,
      previewClaimAssets,
      createdAt: createdAtSec * 1000,
      claimableAt: claimableAtSec * 1000,
      isClaimable,
      status,
      claimTxHash: claimTxHash ?? existing?.claimTxHash ?? null,
      updatedAt: nowMs,
    });
  } catch (error) {
    if (throwOnError) {
      if (error instanceof ContractError) throw error;
      throw new ContractError(502, 'rpc_failed', `查询 UnlockReceipt #${tokenId} 失败：${sanitizeFlashLoopError(error)}`);
    }
    eng.log(`刷新 UnlockReceipt #${tokenId} 失败：${sanitizeFlashLoopError(error)}`);
    return null;
  }
}

export async function refreshTrackedUnlocks(eng: FlashLoopEngineHost, signal: AbortSignal): Promise<void> {
  const t = eng.now();
  if (t - eng.lastUnlockRefreshAt < UNLOCK_REFRESH_MS) return;
  eng.lastUnlockRefreshAt = t;
  const list = eng.store.listUnlocks().filter(u => u.status === 'locked' || u.status === 'claimable');
  for (const item of list) {
    if (signal.aborted || eng.closed) break;
    await queryAndUpsertUnlock(eng, item.tokenId, item.apyShares, item.claimTxHash, signal, false);
  }
}
