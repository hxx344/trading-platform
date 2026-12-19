// Apyx CoW/Kyber 热钱包管理、RPC 池、链上状态读取与授权子模块。
import { isDeepStrictEqual } from 'node:util';
import { ContractError } from '../../contracts.ts';
import { lower, quantity } from '../../mev/codec.ts';
import type { RpcClient } from '../../mev/rpc.ts';
import { untilAborted } from '../../until-aborted.ts';
import { COW_CONTRACTS, ETH_MAINNET_CHAIN_ID, MAX_RPC_HEAD_JUMP_BLOCKS, isVaultRecoveryAction, vaultHeadIsCurrent } from '../contracts.ts';
import { sanitizeExecError } from '../exec-types.ts';
import type { ApyxApproveTxRecord, ApyxExecWalletFingerprint, ApyxWalletMode } from '../exec-types.ts';
import { APYX_REMOVE_INVALID_WALLET_CONFIRM, broadcastSignedTransaction, buildVaultOwnerCalldata, checkLegacyNonceBeforeSigning, checkRotationNonce, cleanApyxWalletTemps, createFailoverEthMainnetRpc, hasApyxWalletFile, parseApyxWalletRpcConfig, parseApyxWalletSetup, parseDecimalToRaw, planApproveTransaction, readApyxWallet, readLegacyDeployIdentity, readOnchainVaultWalletState, readOnchainWalletState, removeApyxWallet, resetFailoverHeadState, resolveWalletRpcUrls, signApproveTransaction, tokenContractFor, walletExpectedCodeHash, walletExpectedOwner, walletModeOf, walletOperatorAddress, walletOperatorPrivateKey, walletRpcHost, walletTradingAddress, walletVaultAddress, walletVaultDomain, walletWithRotatedOperator, writeApyxWallet } from '../wallet.ts';
import type { ApyxApproveToken, ApyxOnchainVaultState, ApyxOnchainWalletState, ApyxVaultWalletFile, ApyxWalletFile, FailoverEthMainnetRpc, VaultOwnerCalldataReply } from '../wallet.ts';
import type { ExecEngineHost } from './context.ts';
import { EMPTY_OWNER, MANUAL_ONCHAIN_REFRESH_COOLDOWN_MS, VAULT_REJECT_REFRESH_COOLDOWN_MS, VIEWER_ACTIVE_TTL_MS, WALLET_POLL_FAST_MS, WALLET_POLL_IDLE_MS, WALLET_POLL_RUNNING_MS, WALLET_POLL_VIEWER_MS, hashPayload, vaultIdentityError } from './types.ts';
import type { ApyxExecStateView } from './types.ts';

function vaultHistoryKey(eng: ExecEngineHost, wallet: ApyxVaultWalletFile): string {
  return `${lower(wallet.vaultAddress)}:${walletOperatorAddress(wallet)}:${walletExpectedCodeHash(wallet) ?? ''}`;
}

export function getVaultReadHistory(eng: ExecEngineHost, wallet: ApyxVaultWalletFile | null | undefined): { height: number; observedAtMs: number; budget: ApyxOnchainWalletState | null; corroborated: boolean } | undefined {
  if (!wallet || wallet.mode !== 'vault') return undefined;
  return eng.vaultReadHistory.get(vaultHistoryKey(eng, wallet));
}

function setVaultReadHistory(eng: ExecEngineHost, wallet: ApyxVaultWalletFile, entry: { height: number; observedAtMs: number; budget: ApyxOnchainWalletState | null; corroborated: boolean }): void {
  eng.vaultReadHistory.set(vaultHistoryKey(eng, wallet), entry);
}

export function rpcForWallet(eng: ExecEngineHost, wallet: ApyxWalletFile | null, signal: AbortSignal): RpcClient {
  const urls = resolveWalletRpcUrls(wallet);
  const onWatermarkHealed = (newHeight: number, observedAtMs: number, corroboratedCount?: number): void => {
    if (wallet?.mode !== 'vault') return;
    const prev = eng.getVaultReadHistory(wallet);
    if (prev && prev.height - newHeight > MAX_RPC_HEAD_JUMP_BLOCKS) {
      setVaultReadHistory(eng, wallet, {
        height: newHeight,
        observedAtMs,
        budget: null,
        corroborated: (corroboratedCount ?? 0) >= 2,
      });
      eng.log(`主网多 RPC 高水位自愈至 #${newHeight}，已同步下调金库已核实高度基线（原 #${prev.height}）`);
    }
  };
  if (eng.customCreateRpcClient) {
    if (urls.length <= 1 || !wallet?.rpcUrls?.length) {
      return eng.customCreateRpcClient(urls[0]!, signal);
    }
    const createClient = eng.customCreateRpcClient;
    return createFailoverEthMainnetRpc(urls, {
      signal,
      cooldowns: eng.rpcCooldowns,
      onWatermarkHealed,
      now: eng.now,
      createClient: url => createClient(url, signal),
    });
  }
  return createFailoverEthMainnetRpc(urls, {
    fetchImpl: eng.fetchImpl,
    signal,
    cooldowns: eng.rpcCooldowns,
    onWatermarkHealed,
    now: eng.now,
  });
}

export function currentWalletFingerprint(eng: ExecEngineHost): ApyxExecWalletFingerprint | null {
  if (!eng.wallet) return null;
  const domain = walletVaultDomain(eng.wallet);
  return {
    mode: walletModeOf(eng.wallet),
    tradingAddress: walletTradingAddress(eng.wallet),
    operatorAddress: walletOperatorAddress(eng.wallet),
    vaultAddress: walletVaultAddress(eng.wallet),
    expectedOwner: walletExpectedOwner(eng.wallet),
    expectedCodeHash: walletExpectedCodeHash(eng.wallet),
    domainName: domain?.domainName ?? null,
    domainVersion: domain?.domainVersion ?? null,
  };
}

export function walletFingerprintMatches(eng: ExecEngineHost, expected: ApyxExecWalletFingerprint | null): boolean {
  const actual = eng.currentWalletFingerprint();
  if (!expected || !actual) return false;
  return expected.mode === actual.mode
    && expected.tradingAddress === actual.tradingAddress
    && expected.operatorAddress === actual.operatorAddress
    && expected.vaultAddress === actual.vaultAddress
    && expected.expectedOwner === actual.expectedOwner
    && expected.expectedCodeHash === actual.expectedCodeHash
    && expected.domainName === actual.domainName
    && expected.domainVersion === actual.domainVersion;
}

/** L207：实盘启动或自动恢复前复核磁盘钱包文件未被删除或改写。 */
export function verifyDiskWalletForLive(eng: ExecEngineHost): void {
  try {
    eng.requireActiveWalletOnDisk();
  } catch (error) {
    const reason = error instanceof ContractError ? error.message : '磁盘上的 Apyx 钱包文件已被移除或更改（L207）';
    purgeRevokedWalletMemory(eng, reason);
    eng.walletError = '磁盘上的 Apyx 钱包文件已被移除或更改（L207）';
    throw new ContractError(409, 'wallet_revoked', reason);
  }
}

async function recoverSignedDeploys(eng: ExecEngineHost, rpc: RpcClient, records: { txHash: string; at: number }[]): Promise<boolean> {
  if (!records.length) return true;
  const replies = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    ...records.map(row => ({ method: 'eth_getTransactionByHash', params: [row.txHash] })),
  ]).catch(() => []);
  if (eng.closed) throw new ContractError(503, 'stopping', '钱包交易核对期间服务已停止');
  const chainReply = replies[0];
  if (!chainReply?.ok) return false;
  let chainId: bigint;
  try { chainId = quantity(chainReply.result); } catch { return false; }
  if (chainId !== ETH_MAINNET_CHAIN_ID) return false;
  let verified = 0;
  for (const [index, row] of records.entries()) {
    const reply = replies[index + 1];
    const identity = reply?.ok && readLegacyDeployIdentity(reply.result, row.txHash);
    if (identity) {
      eng.store.importDeployNonce({ ...identity, txHash: row.txHash, at: row.at });
      verified++;
    }
  }
  return verified === records.length;
}

export async function checkWalletNonceBeforeSigning(eng: ExecEngineHost,
  rpc: RpcClient,
  sender: string,
  planned: number,
  confirmation?: unknown,
  options?: { excludeVaultTxHashes?: readonly string[] },
): Promise<void> {
  const unlocated = eng.store.takeUnlocatedDeploys(sender);
  if (unlocated.length) {
    const spellings = new Set([sender]);
    if (typeof confirmation === 'string' && lower(confirmation.trim()) === sender) spellings.add(confirmation);
    for (const prior of unlocated) {
      if (!prior.sender && [...spellings].some(confirmOperator =>
        hashPayload('vault-deploy', { requestId: prior.requestId, confirmOperator }) === prior.payloadHash)) {
        eng.store.bindUnlocatedDeploySender(prior.txHash, sender);
      }
    }
    await recoverSignedDeploys(eng, rpc, unlocated);
    const pending = eng.store.unlocatedDeploys(sender, 1)[0];
    if (pending) throw new ContractError(409, 'wallet_tx_unverified', `旧金库部署 ${pending.txHash} 的原发送者或 nonce 尚待核实，请更换可读取原交易的主网 RPC 后重试`);
  }
  const highest = eng.store.highestUnverifiedNonce(sender, undefined, options);
  const consumed = await checkLegacyNonceBeforeSigning(rpc, sender, highest, planned);
  if (eng.closed) throw new ContractError(503, 'stopping', '钱包交易核对期间服务已停止');
  if (consumed !== null) eng.store.consumeDeployNoncesThrough(sender, consumed);
}

export function reloadWalletFromDisk(eng: ExecEngineHost): void {
  cleanApyxWalletTemps(eng.dataDir);
  eng.wallet = null;
  eng.walletError = null;
  eng.walletFileInvalid = false;
  eng.onchainWallet = null;
  eng.onchainVault = null;
  try {
    const loaded = readApyxWallet(eng.dataDir);
    if (loaded) {
      const opAddr = walletOperatorAddress(loaded);
      const vaultAddr = walletVaultAddress(loaded);
      const others = eng.otherWallets();
      if (others.some(o => lower(o) === opAddr || (vaultAddr !== null && lower(o) === vaultAddr))) {
        eng.walletError = '已录入钱包与 ASTER 或 MEV 共用地址，已拒绝采用，请更换专用钱包';
        eng.walletFileInvalid = true;
        eng.log(eng.walletError);
      } else {
        eng.wallet = loaded;
      }
    }
  } catch (error) {
    eng.walletError = sanitizeExecError(error);
    eng.walletFileInvalid = true;
    eng.log(`读取热钱包失败：${eng.walletError}`);
  }
}

/** 实时复核磁盘上的 apyx-wallet.json 是否确实无法加载或与 ASTER/MEV 地址冲突，防止绕过地址确认误删有效钱包。 */
function isDiskWalletInvalid(eng: ExecEngineHost): boolean {
  if (!hasApyxWalletFile(eng.dataDir)) return false;
  try {
    const loaded = readApyxWallet(eng.dataDir);
    if (!loaded) return false;
    const opAddr = walletOperatorAddress(loaded);
    const vaultAddr = walletVaultAddress(loaded);
    const others = eng.otherWallets();
    return others.some(o => lower(o) === opAddr || (vaultAddr !== null && lower(o) === vaultAddr));
  } catch {
    return true;
  }
}

export function walletMode(eng: ExecEngineHost): ApyxWalletMode | null {
  return eng.wallet ? walletModeOf(eng.wallet) : null;
}

export function operatorAddress(eng: ExecEngineHost): string | null {
  return eng.wallet ? walletOperatorAddress(eng.wallet) : null;
}

export function tradingAddress(eng: ExecEngineHost): string | null {
  return eng.wallet ? walletTradingAddress(eng.wallet) : null;
}

export function vaultAddress(eng: ExecEngineHost): string | null {
  return eng.wallet ? walletVaultAddress(eng.wallet) : null;
}

/** 返回服务器热私钥地址供全平台跨模块互斥检查。 */
export function walletAddress(eng: ExecEngineHost): string | null {
  return eng.operatorAddress();
}

function isViewerActive(eng: ExecEngineHost, t = eng.now()): boolean {
  return eng.lastViewedAt > 0 && t - eng.lastViewedAt <= VIEWER_ACTIVE_TTL_MS;
}

/** 按运行状态与页面查看活跃度动态决定链上钱包/金库轮询间隔（不影响每 5s CoW 查单与 STRC 对冲）。 */
export function walletPollIntervalMs(eng: ExecEngineHost, t = eng.now()): number {
  if (eng.onchainWallet === null || eng.lastVaultCancelFailEthWei !== null) {
    return WALLET_POLL_FAST_MS;
  }
  if (eng.store.listPendingApproveTxs().length > 0 || eng.store.listPendingVaultTxs().length > 0) {
    return WALLET_POLL_FAST_MS;
  }
  if (eng.status === 'running' && eng.mode === 'live') {
    return WALLET_POLL_RUNNING_MS;
  }
  if (
    eng.store.listTrackingCowOrders('live').length > 0
    || eng.store.listActiveKyberOrders('live').length > 0
    || eng.store.listProvisionalKyberFillEvents().length > 0
    || eng.store.listActivePositions('live').length > 0
  ) {
    return WALLET_POLL_RUNNING_MS;
  }
  return isViewerActive(eng, t) ? WALLET_POLL_VIEWER_MS : WALLET_POLL_IDLE_MS;
}

/**
 * 供手动「立即刷新」联动即时刷新当前钱包/金库或暂存金库的链上状态：
 * - 独立 10 秒冷却 + 按 walletEpoch 作用域单飞，防 feed.inflightPoll 重叠穿透冷却或击穿 L093；
 * - 底层刷新仅绑定 ioStopCtrl.signal，对 HTTP 调用方按 untilAborted 脱钩取消，防止客户端断连污染持久报错。
 */
export async function refreshOnchainNow(eng: ExecEngineHost, signal?: AbortSignal): Promise<{ refreshed: boolean }> {
  if (eng.closed || eng.draining || signal?.aborted || !eng.wallet) {
    return { refreshed: false };
  }
  const epoch = eng.walletEpoch;
  if (eng.manualOnchainRefreshInflight && eng.manualOnchainRefreshInflight.epoch === epoch) {
    await untilAborted(eng.manualOnchainRefreshInflight.promise, signal);
    return { refreshed: false };
  }
  const t = eng.now();
  if (
    eng.lastManualOnchainRefresh
    && eng.lastManualOnchainRefresh.epoch === epoch
    && t - eng.lastManualOnchainRefresh.at < MANUAL_ONCHAIN_REFRESH_COOLDOWN_MS
  ) {
    return { refreshed: false };
  }
  eng.lastManualOnchainRefresh = { epoch, at: t };
  const work = (async () => {
    if (eng.wallet) {
      await eng.refreshWalletOnchainState(eng.ioStopCtrl.signal, true);
    }
  })().finally(() => {
    if (eng.manualOnchainRefreshInflight?.promise === work) {
      eng.manualOnchainRefreshInflight = null;
    }
  });
  eng.manualOnchainRefreshInflight = { epoch, promise: work };
  await untilAborted(work, signal);
  return { refreshed: true };
}

// ---- 热钱包与有界链上授权接口 ----

export function setupWallet(eng: ExecEngineHost, body: unknown): Promise<ApyxExecStateView> {
  return bindWallet(eng, body, false);
}

export function rotateOperator(eng: ExecEngineHost, body: unknown): Promise<ApyxExecStateView> {
  return bindWallet(eng, body, true);
}

function requireRotationWallet(eng: ExecEngineHost): ApyxVaultWalletFile {
  const disk = eng.requireActiveWalletOnDisk();
  if (disk.mode !== 'vault') throw new ContractError(409, 'vault_mode_required', '仅已绑定的金库可更换 Operator');
  if (eng.closed || eng.draining || eng.status === 'running' || eng.status === 'paused' || eng.pendingAutoResume
      || eng.tickInflight || eng.bootRecoveryPromise || eng.legacyReceiptWork || eng.pendingHalts.size
      || eng.inFlightCommands.size || eng.inFlightOrderSubmits.size || eng.positionLocks.size || eng.hedger.activeInFlightCount()) {
    throw new ContractError(409, 'engine_busy', '请先停止执行、取消自动恢复，并等待当前核对与写入完成');
  }
  const vault = walletTradingAddress(disk);
  const sender = walletOperatorAddress(disk);
  if (eng.store.listTrackingCowOrders('live').length || eng.store.unverifiedArchivedCowOrders(1).length || eng.store.pendingCowOrphans(vault, 'vault', 1).length
      || eng.store.listProvisionalReorgRecoveryOrders().length || eng.store.listActiveKyberOrders('live').length || eng.store.hasAttentionKyberOrder(vault)
      || eng.store.listProvisionalKyberFillEvents().length || eng.store.listUnsettledHedges().some(h => h.mode === 'live')
      || eng.store.listKyberDust(vault).some(d => BigInt(d.accumulatedUsdcRaw) > 0n || BigInt(d.accumulatedQtyRaw) > 0n)
      || eng.store.listPendingApproveTxs().length || eng.store.listPendingVaultTxs().length
      || eng.store.legacyReceipts(sender, vault, Number.MAX_SAFE_INTEGER).length) {
    throw new ContractError(409, 'unsettled_writes', '仍有待结清的订单、成交、对冲或 Operator 交易，请核清后再更换');
  }
  if (eng.store.listActivePositions('live').some(p => p.status !== 'hedged' || p.walletMode !== 'vault'
      || lower(p.vaultAddress ?? p.tradingAddress ?? '') !== vault || (p.tradingAddress && lower(p.tradingAddress) !== vault)
      || eng.store.positionFillState(p) !== 'verified')) {
    throw new ContractError(409, 'unsettled_position', '仅允许保留已终局、已完成对冲且归属当前金库的持仓');
  }
  return disk;
}

function bindWallet(eng: ExecEngineHost, body: unknown, rotate: boolean): Promise<ApyxExecStateView> {
  return eng.enqueueLifecycle(async () => {
    if (eng.mode === 'live' && eng.status === 'running') {
      throw new ContractError(409, 'live_running', '实盘运行中禁止更换热钱包，请先停止实盘');
    }
    if (!rotate && eng.wallet) {
      // P1-D2（L207）：首次录入前先核对磁盘钱包未被吊销或替换，防止已删除钱包误阻断重绑或静默覆盖新钱包
      if (!hasApyxWalletFile(eng.dataDir)) {
        purgeRevokedWalletMemory(eng);
      } else {
        eng.requireActiveWalletOnDisk();
        throw new ContractError(409, 'wallet_exists', '已录入热钱包，如需更换请先移除当前热钱包');
      }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
    const before = rotate ? requireRotationWallet(eng) : null;
    const candidate = before ? walletWithRotatedOperator(before, body) : null;
    const parsed = parseApyxWalletSetup(candidate ?? body, eng.otherWallets());
    if (candidate) parsed.wallet = candidate;

    // 先在内存中做主网链上核对（expectedCodeHash、协议/币对/自定义 EIP-712 域、expectedOwner 与 ownerSeparationOk），核验通过后再落盘
    if (!rotate) {
      eng.rpcCooldowns.clear();
      resetFailoverHeadState(eng.rpcCooldowns);
    }
    const rpc = eng.rpcForWallet(before ?? parsed.wallet, eng.ioStopCtrl.signal);
    let preOnchainWallet: ApyxOnchainWalletState | null = null;
    let preOnchainVault: ApyxOnchainVaultState | null = null;
    let preHeadCurrent = false;
    let preOnchainError: string | null = null;
    eng.rotatingOperator = rotate;
    try {
      if (parsed.wallet.mode === 'vault') {
        if (before) {
          const sender = walletOperatorAddress(before);
          const nextNonce = await checkRotationNonce(rpc, sender);
          // 与签名前核对共用只读路径：先定位旧部署，再用规范最终块的账户计数结清历史 nonce。
          await eng.checkWalletNonceBeforeSigning(rpc, sender, nextNonce, 'previousOperator' in body ? body.previousOperator : undefined);
        }
        const res = await readBoundVault(eng, rpc, parsed.wallet, false, before ?? parsed.wallet);
        preOnchainWallet = res.onchain;
        preOnchainVault = res.vault;
        preHeadCurrent = res.headCurrent;
      } else {
        preOnchainWallet = await readOnchainWalletState(rpc, parsed.operatorAddress, eng.now);
        preHeadCurrent = true;
      }
    } catch (error) {
      if (rotate && error instanceof ContractError) throw error;
      preOnchainError = sanitizeExecError(error);
    } finally {
      eng.rotatingOperator = false;
      if (before && !isDeepStrictEqual(requireRotationWallet(eng), before)) throw new ContractError(409, 'wallet_changed', '核验期间原钱包文件已变化');
    }

    if (parsed.mode === 'vault') {
      if (!preOnchainVault) throw new ContractError(502, 'rpc_unavailable', `无法经 RPC 核验金库：${preOnchainError ?? '链上状态缺失'}`);
      const issue = vaultIdentityError(preOnchainVault, parsed.expectedOwner);
      if (issue) throw issue;
      if (preOnchainVault.error) throw new ContractError(502, 'rpc_incomplete', preOnchainVault.error);
    }

    if (eng.closed || (eng.mode === 'live' && eng.status === 'running')) {
      throw new ContractError(409, 'live_running', '实盘运行中禁止更换热钱包，请先停止实盘');
    }
    if (!before && eng.wallet) {
      throw new ContractError(409, 'wallet_exists', '已录入热钱包，如需更换请先移除当前热钱包');
    }
    // 首次绑定和换钥均可能与另一模块的链上核验并发，落盘前再次检查地址归属。
    parseApyxWalletSetup(parsed.wallet, eng.otherWallets());
    if (before) {
      const sender = walletOperatorAddress(before);
      if (eng.store.unlocatedDeploys(sender, 1).length || eng.store.highestUnverifiedNonce(sender) !== null) {
        throw new ContractError(409, 'wallet_tx_unverified', '原 Operator 仍有待核实的历史交易');
      }
      if (!isDeepStrictEqual(eng.requireActiveWalletOnDisk(), before)) throw new ContractError(409, 'wallet_changed', '核验期间原钱包文件已变化');
    }
    writeApyxWallet(eng.dataDir, parsed.wallet);
    if (parsed.wallet.mode === 'vault' && preOnchainWallet && preOnchainVault && preHeadCurrent) {
      const usable = !preOnchainVault.error
        && preOnchainVault.paused === false
        && !vaultIdentityError(preOnchainVault, walletExpectedOwner(parsed.wallet));
      const consensus = (rpc as Partial<FailoverEthMainnetRpc>).getHeadConsensus?.();
      const corroborated = Boolean(
        consensus
        && consensus.corroboratedCount >= 2
        && Math.abs(preOnchainWallet.blockNumber - consensus.highestBlock) <= 2,
      );
      setVaultReadHistory(eng, parsed.wallet, {
        height: preOnchainWallet.blockNumber,
        observedAtMs: eng.now(),
        budget: usable ? preOnchainWallet : null,
        corroborated,
      });
    }
    eng.walletEpoch++;
    if (rotate) eng.receiptSearches.clear();
    eng.wallet = parsed.wallet;
    eng.clearLiveAutoResumeIfAny();
    eng.walletError = null;
    eng.walletFileInvalid = false;
    eng.onchainWallet = preOnchainWallet;
    eng.onchainVault = preOnchainVault;
    eng.onchainWalletError = preOnchainError;
    eng.lastWalletPollAt = eng.now();
    eng.lastVaultCancelFailAt = 0;
    eng.lastVaultCancelFailEthWei = null;
    // 新录入热钱包/金库必须强制经过远端 CoW 孤儿挂单核对后才可启动实盘
    eng.bootRecovered = false;
    eng.bootRecoveryError = null;
    eng.bootRecoveryPromise = null;

    if (parsed.mode === 'vault') {
      eng.onAlert?.(
        'apyx-progress',
        `【Apyx Vault 通用金库已绑定】金库 ${parsed.tradingAddress.slice(0, 6)}…${parsed.tradingAddress.slice(-4)} / Operator ${parsed.operatorAddress.slice(0, 6)}…${parsed.operatorAddress.slice(-4)}，节点 ${walletRpcHost(parsed.wallet.rpcUrl)}`,
      );
    } else {
      eng.onAlert?.('apyx-progress', `【Apyx 热钱包已录入】地址 ${parsed.address.slice(0, 6)}…${parsed.address.slice(-4)}，节点 ${walletRpcHost(parsed.wallet.rpcUrl)}`);
    }
    return eng.stateView();
  });
}

function purgeRevokedWalletMemory(eng: ExecEngineHost, reason = '磁盘上的 Apyx 钱包文件已被移除或更改（L207），已取消自动恢复实盘'): void {
  if (eng.wallet) {
    eng.wallet = null;
    eng.walletError = null;
    eng.walletFileInvalid = false;
    eng.onchainWallet = null;
    eng.onchainVault = null;
    eng.onchainWalletError = null;
    eng.lastWalletPollAt = 0;
    eng.lastVaultCancelFailAt = 0;
    eng.lastVaultCancelFailEthWei = null;
    eng.vaultReadHistory.clear();
    eng.walletEpoch++;
  }
  if (eng.pendingAutoResume?.intent.mode === 'live') {
    const pending = eng.pendingAutoResume;
    eng.blockAutoResume(pending.intent, reason, pending.attempts + 1);
  }
}

export function requireActiveWalletOnDisk(eng: ExecEngineHost): ApyxWalletFile {
  if (!hasApyxWalletFile(eng.dataDir)) {
    purgeRevokedWalletMemory(eng);
    throw new ContractError(409, 'wallet_changed', '磁盘上的钱包文件已被移除（L207 吊销），已清空内存热私钥');
  }
  let disk: ApyxWalletFile | null;
  try {
    disk = readApyxWallet(eng.dataDir);
  } catch (error) {
    // #14 P2-1：磁盘钱包文件被篡改/损坏时同样立即清空内存热私钥并取消实盘自动恢复（L207）
    const detail = sanitizeExecError(error);
    purgeRevokedWalletMemory(eng, `磁盘上的钱包文件损坏或不可读（L207 吊销）：${detail}`);
    eng.walletError = detail;
    eng.walletFileInvalid = true;
    throw new ContractError(409, 'wallet_changed', `磁盘上的钱包文件已损坏或不可读（L207 吊销）：${detail}`);
  }
  if (!disk) {
    purgeRevokedWalletMemory(eng);
    throw new ContractError(409, 'wallet_changed', '磁盘上的钱包文件已被移除（L207 吊销），已清空内存热私钥');
  }
  const diskDomain = walletVaultDomain(disk);
  const curDomain = eng.wallet ? walletVaultDomain(eng.wallet) : null;
  const rpcUrlsEqual = JSON.stringify(disk.rpcUrls ?? []) === JSON.stringify(eng.wallet?.rpcUrls ?? []);
  if (
    !eng.wallet
    || walletOperatorPrivateKey(disk) !== walletOperatorPrivateKey(eng.wallet)
    || walletModeOf(disk) !== walletModeOf(eng.wallet)
    || walletVaultAddress(disk) !== walletVaultAddress(eng.wallet)
    || walletExpectedCodeHash(disk) !== walletExpectedCodeHash(eng.wallet)
    || diskDomain?.domainName !== curDomain?.domainName
    || diskDomain?.domainVersion !== curDomain?.domainVersion
    || walletExpectedOwner(disk) !== walletExpectedOwner(eng.wallet)
    || disk.rpcUrl !== eng.wallet.rpcUrl
    || !rpcUrlsEqual
  ) {
    purgeRevokedWalletMemory(eng, '磁盘上的钱包文件已更换或配置变更（L207 吊销），已清空内存热私钥');
    throw new ContractError(409, 'wallet_changed', '磁盘上的钱包已移除或更换，请重新核对原钱包');
  }
  return disk;
}

export async function updateWalletRpc(eng: ExecEngineHost, body: unknown): Promise<ApyxExecStateView> {
  return eng.enqueueLifecycle(async () => {
    if (eng.closed || eng.draining) {
      throw new ContractError(503, 'stopping', '服务正在停止，禁止更换以太坊主网 RPC 节点');
    }
    if (
      (eng.mode === 'live' && eng.status === 'running')
      || eng.pendingAutoResume?.intent.mode === 'live'
    ) {
      throw new ContractError(409, 'live_running', '实盘运行或等待自动恢复期间禁止更换以太坊主网 RPC 节点');
    }
    if (!eng.wallet) throw new ContractError(409, 'wallet_missing', '请先录入热钱包');
    const nextRpcCfg = parseApyxWalletRpcConfig(body);
    const disk = eng.requireActiveWalletOnDisk();
    const { rpcUrl: _previousRpc, rpcUrls: _previousRpcUrls, ...identity } = disk;
    const updated: ApyxWalletFile = {
      ...identity,
      ...(nextRpcCfg.rpcUrl ? { rpcUrl: nextRpcCfg.rpcUrl } : {}),
      ...(nextRpcCfg.rpcUrls ? { rpcUrls: nextRpcCfg.rpcUrls } : {}),
    };
    writeApyxWallet(eng.dataDir, updated);
    eng.walletEpoch++;
    eng.rpcCooldowns.clear();
    resetFailoverHeadState(eng.rpcCooldowns);
    eng.bootRecovered = false;
    eng.bootRecoveryError = null;
    eng.wallet = updated;
    eng.receiptSearches = new Map();
    eng.onchainWallet = null;
    eng.onchainVault = null;
    eng.onchainWalletError = null;
    eng.lastWalletPollAt = 0;
    eng.lastVaultCancelFailAt = 0;
    eng.lastVaultCancelFailEthWei = null;
    eng.bootRecoveryPromise = null;
    await eng.refreshWalletOnchainState(eng.ioStopCtrl.signal, true).catch(() => undefined);
    return eng.stateView();
  });
}

export async function resetWallet(eng: ExecEngineHost, body: unknown): Promise<ApyxExecStateView> {
  return eng.enqueueLifecycle(async () => {
    if (eng.mode === 'live' && (eng.status === 'running' || eng.status === 'paused')) {
      throw new ContractError(409, 'live_running', '实盘运行或暂停中禁止移除热钱包，请先停止并结清在途订单');
    }
    const tradeAddr = eng.tradingAddress();
    const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
    const diskPresent = !eng.wallet && hasApyxWalletFile(eng.dataDir);
    let removingInvalidFile = false;
    if (diskPresent) {
      if (!isDiskWalletInvalid(eng)) {
        eng.walletFileInvalid = false;
        throw new ContractError(409, 'wallet_changed', '磁盘存在有效但尚未加载的钱包文件，请先核实磁盘配置或重启服务后再按钱包地址确认移除');
      }
      removingInvalidFile = true;
      if (typeof raw.confirm !== 'string' || raw.confirm.trim() !== APYX_REMOVE_INVALID_WALLET_CONFIRM) {
        throw new ContractError(400, 'confirm_mismatch', '确认口令无效，未清除磁盘上的无效钱包配置');
      }
    } else {
      if (!tradeAddr || !eng.wallet) throw new ContractError(409, 'wallet_missing', '当前未录入热钱包');
      // P1-D2（L207）：内存非空分支删除磁盘文件前必须先核对磁盘仍为同一钱包，严禁按旧地址误删替换后的新钱包
      eng.requireActiveWalletOnDisk();
      if (typeof raw.confirm !== 'string' || lower(raw.confirm.trim()) !== tradeAddr) {
        throw new ContractError(400, 'confirm_mismatch', eng.walletMode() === 'vault' ? '确认地址与当前 Vault 金库地址不一致' : '确认地址与当前热钱包地址不一致');
      }
    }
    if (eng.store.listTrackingCowOrders('live').length > 0) {
      throw new ContractError(409, 'open_orders', '仍有未结清的实盘 CoW 挂单，请等其撤销或过期结清后再移除热钱包');
    }
    if (eng.store.listActiveKyberOrders('live').length > 0 || eng.store.hasAttentionKyberOrder('live')) {
      throw new ContractError(409, 'open_kyber_orders', '仍有未结清的实盘 KyberSwap DSLO 挂单，请等其链上硬撤或过期结清后再移除热钱包');
    }
    if (eng.store.listProvisionalKyberFillEvents().length > 0) {
      throw new ContractError(409, 'provisional_kyber_fills', '仍有等待主网 finalized 终局核验的 Kyber 成交事件，请等其终局后再移除热钱包');
    }
    if (eng.store.listKyberDust(tradeAddr ?? undefined).some(d => BigInt(d.accumulatedUsdcRaw) > 0n || BigInt(d.accumulatedQtyRaw) > 0n)) {
      throw new ContractError(409, 'unhedged_kyber_dust', '仍有未归并的 Kyber 尾差碎单缓冲余额，请人工核对归零后再移除热钱包');
    }
    if (eng.store.listActivePositions('live').length > 0) {
      throw new ContractError(409, 'open_positions', '仍有未平仓实盘持仓，请平仓或核实归档后再移除热钱包');
    }
    if (eng.store.listUnsettledHedges().some(h => h.mode === 'live')) {
      throw new ContractError(409, 'unsettled_hedges', '仍有在途实盘 STRC 对冲单，请等其结清后再移除热钱包');
    }
    if (eng.store.listPendingApproveTxs().length > 0) {
      throw new ContractError(409, 'approve_pending', '仍有在途主网授权交易等待确认，请等其终态后再移除热钱包');
    }
    if (eng.store.listPendingVaultTxs().length > 0) {
      throw new ContractError(409, 'vault_tx_pending', '仍有在途 Vault 链上风控交易等待确认，请等其终态后再移除热钱包');
    }
    removeApyxWallet(eng.dataDir);
    eng.walletEpoch++;
    eng.rpcCooldowns.clear();
    resetFailoverHeadState(eng.rpcCooldowns);
    eng.vaultReadHistory.clear();
    eng.wallet = null;
    eng.clearLiveAutoResumeIfAny();
    eng.walletError = null;
    eng.walletFileInvalid = false;
    eng.onchainWallet = null;
    eng.onchainVault = null;
    eng.onchainWalletError = null;
    eng.lastWalletPollAt = 0;
    eng.lastVaultCancelFailAt = 0;
    eng.lastVaultCancelFailEthWei = null;
    eng.bootRecovered = false;
    eng.bootRecoveryError = null;
    eng.bootRecoveryPromise = null;
    if (removingInvalidFile) {
      eng.onAlert?.('apyx-progress', '【Apyx 无效钱包配置已清除】磁盘上的旧版或损坏 apyx-wallet.json 已移除');
    } else {
      eng.onAlert?.('apyx-progress', `【Apyx 钱包配置已移除】原交易地址 ${tradeAddr!.slice(0, 6)}…${tradeAddr!.slice(-4)} 已从磁盘删除`);
    }
    return eng.stateView();
  });
}

export function approveToken(eng: ExecEngineHost, input: {
  requestId: string;
  token: unknown;
  amount: unknown;
  confirmWallet: unknown;
}, subject: string): Promise<ApyxExecStateView> {
  return eng.runIdempotent('approve', input.requestId, subject, input, 'apyx-approve', async markDispatched => {
    if (input.token !== 'USDC' && input.token !== 'apxUSD') {
      throw new ContractError(400, 'invalid_token', 'token 须为 USDC 或 apxUSD');
    }
    if (typeof input.amount !== 'string' || !input.amount.trim()) {
      throw new ContractError(400, 'invalid_amount', 'amount 须为非负数字字符串');
    }
    if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
      throw new ContractError(400, 'invalid_confirm', '缺少热钱包确认地址');
    }
    const token = input.token as ApyxApproveToken;
    const amount = input.amount.trim();
    const confirmWallet = input.confirmWallet.trim();
    const mode = eng.walletMode();
    const opAddr = eng.operatorAddress();
    const tradeAddr = eng.tradingAddress();
    if (!mode || !opAddr || !tradeAddr || !eng.wallet) {
      throw new ContractError(409, 'wallet_missing', '请先录入以太坊主网热钱包');
    }
    if (mode === 'vault') {
      throw new ContractError(403, 'vault_owner_only', 'Vault 冷热分权模式下 GPv2VaultRelayer 授权仅允许冷钱包 Owner 在链上管理，禁止服务器热钱包代发 approve');
    }
    if (lower(confirmWallet) !== tradeAddr) {
      throw new ContractError(409, 'wallet_mismatch', '确认地址与当前热钱包不一致');
    }
    if (eng.store.listPendingApproveTxs(opAddr).length > 0) {
      throw new ContractError(409, 'approve_pending', '已有在途授权交易正在等待主网确认，请稍后再试');
    }
    const meta = tokenContractFor(token);
    const amountRaw = parseDecimalToRaw(amount, meta.decimals);
    const rpc = eng.rpcForWallet(eng.wallet, eng.ioStopCtrl.signal);
    let plan;
    try {
      plan = await planApproveTransaction(rpc, opAddr, token, amountRaw);
    } catch (error) {
      if (error instanceof ContractError) throw error;
      throw new ContractError(502, 'rpc_failed', `估算主网授权交易失败：${sanitizeExecError(error)}`);
    }
    await eng.checkWalletNonceBeforeSigning(rpc, opAddr, plan.nonce, input.confirmWallet);
    if (eng.draining || eng.closed) throw new ContractError(503, 'stopping', '服务正在停止，已中止新的钱包授权');
    if (!eng.wallet || eng.walletMode() !== 'eoa' || eng.operatorAddress() !== opAddr || eng.ioStopCtrl.signal.aborted) {
      throw new ContractError(409, 'wallet_changed', '原授权钱包已更换或服务已停止');
    }
    const signed = signApproveTransaction(plan, walletOperatorPrivateKey(eng.requireActiveWalletOnDisk()));
    const t = eng.now();
    const rec: ApyxApproveTxRecord = {
      txHash: signed.hash,
      owner: opAddr,
      token,
      spender: COW_CONTRACTS.vaultRelayer.toLowerCase(),
      amountRaw: amountRaw.toString(),
      nonce: signed.nonce,
      gasLimit: signed.gasLimit,
      maxFeePerGas: signed.maxFeePerGas,
      maxPriorityFeePerGas: signed.maxPriorityFeePerGas,
      worstFeeWei: signed.worstFeeWei,
      status: 'prepared',
      blockNumber: null,
      blockHash: null,
      createdAt: t,
      updatedAt: t,
      error: null,
    };
    // L095 / L212：广播前先落盘
    eng.store.tx(() => {
      eng.store.insertApproveTx(rec, true);
    });
    eng.store.beginWalletBroadcast('approve', rec.txHash);
    try {
      const res = await broadcastSignedTransaction(rpc, signed);
      if (res.outcome === 'rejected') {
        const cleanReason = sanitizeExecError(res.reason, 160);
        eng.store.updateApproveTx({ ...rec, status: 'rejected', updatedAt: eng.now(), error: cleanReason });
        throw new ContractError(502, 'tx_rejected', `以太坊节点拒绝授权交易：${cleanReason}`);
      }
      markDispatched();
      if (res.outcome === 'unknown') {
        eng.store.updateApproveTx({ ...rec, status: 'sent', updatedAt: eng.now(), error: `广播结果待核对：${sanitizeExecError(res.reason)}` });
      } else {
        eng.store.updateApproveTx({ ...rec, status: 'sent', updatedAt: eng.now(), error: null });
      }
    } catch (error) {
      if (error instanceof ContractError) throw error;
      // 超时或断连保持 sent 待后台按哈希核对，绝不换 nonce 重发，且标 dispatched 防误落 rejected
      markDispatched();
      eng.store.updateApproveTx({ ...rec, status: 'sent', updatedAt: eng.now(), error: `广播结果待核对：${sanitizeExecError(error)}` });
    }
    eng.onAlert?.('apyx-progress', `【Apyx 链上授权已发出】${token} -> CoW VaultRelayer 额度 ${amount}，交易 ${signed.hash.slice(0, 12)}…`);
    return { referenceId: signed.hash, value: eng.stateView() };
  });
}

async function readBoundVault(eng: ExecEngineHost, rpc: RpcClient, wallet: ApyxVaultWalletFile, recordHistory = true, historyWallet = wallet) {
  const state = await readOnchainVaultWalletState(
    rpc,
    wallet.vaultAddress,
    walletOperatorAddress(wallet),
    walletExpectedCodeHash(wallet)!,
    walletVaultDomain(wallet)!,
    eng.now,
  );
  const nowMs = eng.now();
  const consensus = (rpc as Partial<FailoverEthMainnetRpc>).getHeadConsensus?.();
  const multiNodeFreshConsensus = Boolean(
    consensus
    && consensus.corroboratedCount >= 2
    && Math.abs(state.onchain.blockNumber - consensus.highestBlock) <= 2
    && vaultHeadIsCurrent(state.onchain.blockNumber, state.onchain.blockTimestamp, nowMs, 0),
  );
  let prevHistory = eng.getVaultReadHistory(historyWallet);
  // P1-D3（L223）：若历史高水位仅由单源写入（未获多节点背书）且更换健康节点池后已有 >=2 节点新鲜共识，允许自愈下调，同时保留正常小幅滞后拦截
  if (
    prevHistory
    && !prevHistory.corroborated
    && prevHistory.height - state.onchain.blockNumber > MAX_RPC_HEAD_JUMP_BLOCKS
    && multiNodeFreshConsensus
  ) {
    const healedEntry = {
      height: state.onchain.blockNumber,
      observedAtMs: nowMs,
      budget: null,
      corroborated: true,
    };
    if (recordHistory) setVaultReadHistory(eng, historyWallet, healedEntry);
    eng.log(`金库多节点新鲜共识（${consensus!.corroboratedCount} 节点）自愈下调未背书高水位：#${prevHistory.height} -> #${state.onchain.blockNumber}`);
    prevHistory = healedEntry;
  }
  const seenHeight = prevHistory?.height ?? 0;
  const maxHeight = prevHistory && prevHistory.height > 0
    ? prevHistory.height + Math.ceil(Math.max(0, nowMs - prevHistory.observedAtMs) / 12_000) + MAX_RPC_HEAD_JUMP_BLOCKS
    : undefined;
  const currentHead = vaultHeadIsCurrent(state.onchain.blockNumber, state.onchain.blockTimestamp, nowMs, seenHeight, maxHeight);
  const headBoundsValid = Number.isSafeInteger(state.onchain.blockNumber)
    && state.onchain.blockNumber >= seenHeight
    && (maxHeight === undefined || state.onchain.blockNumber <= maxHeight)
    && state.onchain.blockTimestamp <= nowMs + 30_000;
  if (state.vault.codeVerified && !state.vault.error && !currentHead) {
    state.vault.error = '节点最新区块滞后、超前、异常跳变或低于已核实的金库区块';
  }
  if (recordHistory && currentHead) {
    const usable = !state.vault.error
      && state.vault.paused === false
      && !vaultIdentityError(state.vault, walletExpectedOwner(wallet));
    const corroborated = multiNodeFreshConsensus || Boolean(
      prevHistory?.corroborated
      && state.onchain.blockNumber >= prevHistory.height
      && state.onchain.blockNumber - prevHistory.height <= MAX_RPC_HEAD_JUMP_BLOCKS,
    );
    setVaultReadHistory(eng, wallet, {
      height: state.onchain.blockNumber,
      observedAtMs: nowMs,
      budget: usable ? state.onchain : null,
      corroborated,
    });
  }
  return { ...state, headCurrent: currentHead, headBoundsValid };
}

export async function ownerCalldata(eng: ExecEngineHost, body: unknown): Promise<VaultOwnerCalldataReply> {
  const raw = body as Record<string, unknown> | null;
  if (!eng.wallet) throw new ContractError(409, 'vault_mode_required', '请先绑定金库');
  // P1-D2（L207）：生成冷钱包 Owner calldata 前后均核对磁盘钱包未被吊销或替换
  const disk = eng.requireActiveWalletOnDisk();
  if (disk.mode !== 'vault') throw new ContractError(409, 'vault_mode_required', '请先绑定金库');
  const wallet = eng.wallet;
  if (wallet.mode !== 'vault') throw new ContractError(409, 'vault_mode_required', '请先绑定金库');
  if (raw?.vaultAddress !== undefined && (typeof raw.vaultAddress !== 'string' || lower(raw.vaultAddress.trim()) !== lower(wallet.vaultAddress))) {
    throw new ContractError(409, 'vault_mismatch', '交易目标与当前绑定金库不一致');
  }
  const rpc = eng.rpcForWallet(wallet, eng.ioStopCtrl.signal);
  const { vault } = await readBoundVault(eng, rpc, wallet);
  if (eng.closed || eng.wallet !== wallet) throw new ContractError(409, 'wallet_changed', '核验期间钱包已更换');
  eng.requireActiveWalletOnDisk();
  if (!vault.codeVerified) throw new ContractError(409, 'vault_code_mismatch', vault.error ?? '无法核实金库字节码指纹');
  const reply = buildVaultOwnerCalldata(body, { vaultAddress: wallet.vaultAddress, operatorAddress: walletOperatorAddress(wallet) });
  const recovery = isVaultRecoveryAction({ action: reply.action, amount: raw?.amount, newOperator: raw?.newOperator });
  if (recovery) {
    // 恢复通道在 Operator 已被撤权（stateReadUnauthorized）时仍允许在已通过 expectedCodeHash 核验的前提下生成 calldata，由冷钱包浏览器端按 from=owner 独立复核
    if (!vault.stateReadUnauthorized) {
      if (!vault.protocolMatches || !vault.pairMatches || !vault.domainMatches) {
        throw new ContractError(409, 'vault_domain_mismatch', vault.error ?? '金库链上协议地址、币对或自定义 EIP-712 域与预期不一致');
      }
      if (!vault.owner || vault.owner === EMPTY_OWNER || vault.owner === walletOperatorAddress(wallet) || vault.owner === lower(wallet.vaultAddress)) {
        throw new ContractError(409, 'wallet_confusion', '金库冷钱包所有权尚未核实');
      }
    }
    return reply;
  }
  const issue = vaultIdentityError(vault, walletExpectedOwner(wallet));
  if (issue) throw issue;
  if (vault.error) throw new ContractError(502, 'rpc_incomplete', vault.error);
  if (vault.paused && (reply.action === 'depositUsdc' || reply.action === 'approveRelayer' || reply.action === 'approveSpender')) {
    throw new ContractError(409, 'vault_paused', '暂停期间停止入金和新增授权');
  }
  return reply;
}

export async function refreshWalletOnchainState(eng: ExecEngineHost, signal: AbortSignal, force: boolean): Promise<{ onchain: ApyxOnchainWalletState; vault: ApyxOnchainVaultState | null } | null> {
  const epoch = eng.walletEpoch;
  const walletSnap = eng.wallet;
  if (!walletSnap) return null;
  // #14 P2-1（L207）：每次刷新链上钱包前先核对磁盘钱包文件未被移除、损坏或替换
  try {
    eng.requireActiveWalletOnDisk();
  } catch {
    return null;
  }
  if (epoch !== eng.walletEpoch || !eng.wallet) return null;
  const opAddr = walletOperatorAddress(walletSnap);
  const startedAt = eng.now();
  if (!force && eng.lastWalletPollAt > 0 && startedAt - eng.lastWalletPollAt < eng.walletPollIntervalMs(startedAt)) {
    return null;
  }
  // L049 / L089：记录请求起点作节流基准，并以已落地高水位丢弃迟到的旧响应（不误弃先发先回的最新响应）
  const seq = ++eng.walletPollSeq;
  eng.lastWalletPollAt = startedAt;
  const rpc = eng.rpcForWallet(walletSnap, signal);
  try {
    const state = walletSnap.mode === 'vault'
      ? await readBoundVault(eng, rpc, walletSnap)
      : { onchain: await readOnchainWalletState(rpc, opAddr, eng.now), vault: null, headCurrent: true, headBoundsValid: true };
    if (epoch !== eng.walletEpoch || seq <= eng.walletPollAppliedSeq || eng.closed || eng.ioStopCtrl.signal.aborted || signal.aborted) {
      return null;
    }
    if (walletSnap.mode === 'vault' && !state.headBoundsValid) {
      throw new ContractError(502, 'rpc_stale', state.vault?.error ?? '本次金库状态区块超前、异常跳变或低于已核实的区块高度');
    }
    eng.walletPollAppliedSeq = seq;
    eng.onchainWallet = state.onchain;
    eng.onchainVault = state.vault;
    if (eng.lastVaultCancelFailEthWei !== null && BigInt(state.onchain.ethWei) > BigInt(eng.lastVaultCancelFailEthWei)) {
      eng.lastVaultCancelFailEthWei = null;
      eng.lastVaultCancelFailAt = 0;
    }
    eng.onchainWalletError = null;
    if (walletSnap.mode !== 'vault' || (state.vault !== null && state.vault.codeVerified && !state.vault.error)) {
      eng.pruneVerifiedLiveBuyFills(epoch, state.onchain, true);
    }
    return state;
  } catch (error) {
    if (signal.aborted || eng.ioStopCtrl.signal.aborted || eng.closed) return null;
    if (epoch !== eng.walletEpoch || seq <= eng.walletPollAppliedSeq) return null;
    eng.walletPollAppliedSeq = seq;
    eng.onchainWalletError = sanitizeExecError(error);
    if (walletSnap.mode === 'vault') {
      eng.onchainVault = null;
      eng.onchainWallet = null;
    }
    return null;
  }
}

/** Vault 挂单被 CoW 拒收且链上 isValidSignature 判无效时，受冷却保护即时强刷金库状态对齐 epoch/paused/护栏。 */
export async function maybeRefreshAfterVaultReject(eng: ExecEngineHost, signal: AbortSignal): Promise<void> {
  if (eng.closed || eng.draining || signal.aborted) return;
  const t = eng.now();
  if (eng.lastVaultRejectRefreshAt > 0 && t - eng.lastVaultRejectRefreshAt < VAULT_REJECT_REFRESH_COOLDOWN_MS) return;
  eng.lastVaultRejectRefreshAt = t;
  await eng.refreshWalletOnchainState(signal, true).catch(() => undefined);
}
