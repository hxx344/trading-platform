// Apyx 闪电循环贷在途交易对账、无截止块 RBF、最终性推进与重组回滚保护子模块。
import { randomUUID } from 'node:crypto';
import { cmp, fromUnits, isZero, sub } from '../../decimal.ts';
import { lower, toQuantity } from '../../mev/codec.ts';
import type { Hex } from '../../mev/codec.ts';
import type { RpcClient } from '../../mev/rpc.ts';
import { scaleBigInt } from '../abi.ts';
import { APYX_DECIMALS, MAX_RPC_HEAD_JUMP_BLOCKS, vaultHeadIsCurrent } from '../contracts.ts';
import { submitFlashLoopTransaction } from '../flash-loop-builder.ts';
import { matchesLoopReceipt } from '../flash-loop-receipt.ts';
import type { FlashLoopReceipt as RpcTxReceipt } from '../flash-loop-receipt.ts';
import type { FlashLoopTxRecord } from '../flash-loop-store.ts';
import { sanitizeFlashLoopError } from '../flash-loop-types.ts';
import { flashLoopExpectedCodeHash, flashLoopIdentityPrivateKey, flashLoopOperatorAddress, flashLoopVaultAddress, planFlashLoopOperatorTx, planFlashLoopSelfCancelTx, signFlashLoopOperatorTx, signFlashLoopSelfCancelTx } from '../flash-loop-wallet.ts';
import type { FlashLoopWalletFile } from '../flash-loop-wallet.ts';
import { checkApproveReceipt } from '../wallet.ts';
import type { FlashLoopEngineHost } from './context.ts';
import { collateralSaleIssue, completeSettlement, cumulativeUnwindForCollateral, extractReplacementTxHash, manualShortCloseReason, needsLoopSettlement, partialSaleRemainder, pendingLoopEvidence, repaymentAllocations, saleReceiptContext, saleUnwindTarget, unverifiedTip, verifiedReceiptContext } from './receipt-events.ts';
import { MAX_KEEPER_CONSECUTIVE_REVERTS, parseHexBigInt } from './types.ts';
import type { DeLoopTxContext, EmergencyPauseTxContext, OpenTxContext, OperatorRepayTxContext, ReorgPositionSnapshot } from './types.ts';

async function markTxFinalizedReverted(eng: FlashLoopEngineHost,
  tx: FlashLoopTxRecord,
  blockNumber: number | null,
  blockHash: string | null,
  gasUsed: string | null,
  effectiveGasPriceWei: string | null,
  feeEth: number | null,
  errorText: string,
): Promise<void> {
  let transitioned = false;
  eng.store.tx(() => {
    const freshTx = eng.store.getTx(tx.id);
    if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
    const nowMs = eng.now();
    const reverted: FlashLoopTxRecord = {
      ...freshTx,
      status: 'reverted',
      finalityState: 'finalized',
      finalizedBlockHash: blockHash,
      blockNumber: blockNumber ?? freshTx.blockNumber,
      blockHash: blockHash ?? freshTx.blockHash,
      gasUsed: gasUsed ?? freshTx.gasUsed,
      effectiveGasPriceWei: effectiveGasPriceWei ?? freshTx.effectiveGasPriceWei,
      feeEth: feeEth ?? freshTx.feeEth,
      error: errorText,
      updatedAt: nowMs,
    };
    eng.store.updateTx(reverted);
    eng.store.setMeta(`bundle_null:${freshTx.id}`, null);
    eng.revertUnwindingTargets(reverted, nowMs);
    transitioned = true;
  });
  if (transitioned) {
    const revCount = eng.store.countCanonicalConsecutiveReverts(tx.walletAddress, tx.operatorAddress);
    const reduceRiskReverts = (tx.kind === 'deloop' || tx.kind === 'operator_repay')
      ? eng.store.countCanonicalConsecutiveReduceRiskReverts(tx.walletAddress, tx.operatorAddress)
      : 0;
    if (reduceRiskReverts >= MAX_KEEPER_CONSECUTIVE_REVERTS) {
      eng.onAlert?.(
        'apyx-fault',
        `【Apyx 循环贷减险连续回滚达独立封顶（${reduceRiskReverts}/${MAX_KEEPER_CONSECUTIVE_REVERTS}）】Keeper 已停止自动签名防抽干 Operator ETH，请立即使用冷钱包执行 ownerRepay 或 ownerDeLoop！`,
      );
      await eng.triggerHalt(
        `减险交易按原 Nonce 顺序经 finalized 确认连续回滚 ${reduceRiskReverts} 次（达 Keeper 独立上限 ${MAX_KEEPER_CONSECUTIVE_REVERTS} 次），已停签并升级冷钱包告警（L084 / L213）`,
        'ops',
        tx.mode === 'live' ? 'live' : undefined,
      );
    } else if (revCount >= eng.configState.config.maxConsecutiveReverts) {
      await eng.triggerHalt(`链上按原 Nonce 顺序经 finalized 确认连续回滚 ${revCount} 次，触发熔断停机（L213）`, 'ops', tx.mode === 'live' ? 'live' : undefined);
    }
  }
}

/** P2-36（L213）：调用 checkApproveReceipt 前后自动装载/持久化 receiptSearches 游标，避免重启后慢回执从头扫块。 */
async function checkFlashLoopReceiptFinality(
  eng: FlashLoopEngineHost,
  rpc: RpcClient,
  sender: string,
  txHash: string,
  nonce: number,
  options: { submittedAt?: number; knownBlock?: { number: number; hash: string } },
) {
  const key = lower(txHash);
  if (!eng.receiptSearches.has(key)) {
    const restored = eng.store.loadPendingReceiptSearch(key);
    if (restored.range || restored.paths?.length || restored.currentPaths?.length || restored.nextProof) {
      eng.receiptSearches.set(key, restored);
    }
  }
  const res = await checkApproveReceipt(rpc, sender, txHash, nonce, {
    submittedAt: options.submittedAt,
    now: eng.now,
    searches: eng.receiptSearches,
    knownBlock: options.knownBlock,
  });
  try {
    if (res.state === 'pending') {
      eng.store.savePendingReceiptSearch(key, eng.receiptSearches.get(key));
    } else {
      eng.receiptSearches.delete(key);
      eng.store.savePendingReceiptSearch(key, undefined);
    }
  } catch {
    // 持久化搜索进度失败不影响当拍回执判定
  }
  return res;
}

/** P0-3：串行单飞收编所有并发触发（newHeads / maintenanceTick / recoverOnBoot）的链上对账。 */
function parseTxContextRecord(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function reconcilePendingTxs(eng: FlashLoopEngineHost, signal: AbortSignal): Promise<void> {
  const next = eng.reconcileQueue.then(
    () => eng.runReconcilePendingTxs(signal),
    () => eng.runReconcilePendingTxs(signal),
  );
  eng.reconcileQueue = next.catch(() => undefined);
  return next;
}

export async function runReconcilePendingTxs(eng: FlashLoopEngineHost, signal: AbortSignal): Promise<void> {
  if (!eng.wallet || eng.closed || signal.aborted) return;
  const wallet = eng.ensureWalletOnDisk(eng.wallet);
  if (!wallet) return;
  const vaultAddr = flashLoopVaultAddress(wallet);
  const opAddr = flashLoopOperatorAddress(wallet);
  const pending = eng.store.listPendingExecTxs('live').filter(
    tx => (!tx.walletAddress || lower(tx.walletAddress) === vaultAddr)
      && (!tx.operatorAddress || lower(tx.operatorAddress) === opAddr),
  );
  const rpc = pending.length > 0 ? eng.createExecutionRpc(wallet, signal) : null;

  for (const tx of pending) {
    if (signal.aborted || eng.closed || !rpc) break;
    try {
      const currentCheck = eng.store.getTx(tx.id);
      if (!currentCheck || (currentCheck.status !== 'inflight' && currentCheck.status !== 'prepared')) {
        eng.clearBundleNullCounter(tx.id);
        continue;
      }
      const curTx = currentCheck;
      const sender = lower(tx.operatorAddress ?? opAddr);
      const replies = await rpc.batch([
        { method: 'eth_getTransactionReceipt', params: [tx.txHash] },
        { method: 'eth_getTransactionCount', params: [sender, 'latest'] },
        { method: 'eth_getBlockByNumber', params: ['latest', false] },
      ]);
      const rReceipt = replies[0]!;
      const rNonce = replies[1]!;
      const rBlock = replies[2]!;
      if (!rReceipt.ok || !rNonce.ok || !rBlock.ok) continue;

      const latestNonce = Number(parseHexBigInt(rNonce.result) ?? 0n);
      const latestBlockObj = rBlock.result as { number?: unknown; timestamp?: unknown } | null;
      const latestBlockNum = Number(parseHexBigInt(latestBlockObj?.number) ?? 0n);
      const latestBlockTsSec = parseHexBigInt(latestBlockObj?.timestamp);
      const latestBlockTsMs = latestBlockTsSec !== null && latestBlockTsSec > 0n && latestBlockTsSec <= BigInt(Number.MAX_SAFE_INTEGER) / 1000n
        ? Number(latestBlockTsSec) * 1000
        : null;
      // P1-D11（L223）：强校验非空时间戳、seenHeight 与 maxHeight，跳变或无时间戳块高严禁覆写 lastBlockNumber 且严禁判私有 Bundle dropped
      let verifiedLatestBlockNum = 0;
      if (latestBlockNum > 0 && latestBlockTsMs !== null) {
        const nowMs = eng.now();
        const prevHttp = eng.lastVerifiedHttpBlock;
        const seenHeight = prevHttp?.blockNumber ?? 0;
        const maxHeight = prevHttp
          ? prevHttp.blockNumber + Math.ceil(Math.max(0, nowMs - prevHttp.observedAtMs) / 12_000) + MAX_RPC_HEAD_JUMP_BLOCKS
          : undefined;
        if (vaultHeadIsCurrent(latestBlockNum, latestBlockTsMs, nowMs, seenHeight, maxHeight)
          && eng.recordVerifiedHttpBlock(latestBlockNum, nowMs)) {
          verifiedLatestBlockNum = latestBlockNum;
          if (eng.lastBlockNumber === null || latestBlockNum > eng.lastBlockNumber) {
            eng.lastBlockNumber = latestBlockNum;
          }
        } else {
          eng.log(`对账轮询区块 #${latestBlockNum} 未通过时间戳或高度边界校验（seen=#${seenHeight}${maxHeight !== undefined ? `, max=#${maxHeight}` : ''}），拒绝推进块高及判 dropped`);
        }
      }

      const receipt = rReceipt.result as RpcTxReceipt | null;
      if (receipt && typeof receipt === 'object') {
        if (!matchesLoopReceipt(receipt, tx.txHash, sender)) {
          eng.log(`交易 ${tx.txHash.slice(0, 12)} 回执交易哈希或发送者与原交易不匹配，等待复核（L213）`);
          continue;
        }
        const recBlockNumBig = parseHexBigInt(receipt.blockNumber);
        const recBlockHash = typeof receipt.blockHash === 'string' ? receipt.blockHash.toLowerCase() : null;
        if (recBlockNumBig === null || !recBlockHash) continue;

        // L213：按规范区块校验 blockHash，防短重组误结算
        const canonReplies = await rpc.batch([
          { method: 'eth_getBlockByNumber', params: [toQuantity(recBlockNumBig), false] },
        ]);
        if (!canonReplies[0]?.ok) continue;
        const canonBlock = canonReplies[0].result as { hash?: unknown } | null;
        if (!canonBlock || typeof canonBlock.hash !== 'string' || canonBlock.hash.toLowerCase() !== recBlockHash) {
          eng.log(`交易 ${tx.txHash.slice(0, 12)} 回执块哈希尚未与规范链一致，等待下轮复核（L213）`);
          continue;
        }

        const gasUsedBig = parseHexBigInt(receipt.gasUsed);
        const effGasBig = parseHexBigInt(receipt.effectiveGasPrice);
        const feeEth = gasUsedBig !== null && effGasBig !== null
          ? scaleBigInt(gasUsedBig * effGasBig, 18, 6)
          : null;
        const blockNum = Number(recBlockNumBig);
        const okStatus = receipt.status === '0x1' || receipt.status === '0x01';

        if (!okStatus) {
          // P0-2 (L213)：链尖 0x0 回滚绝不提前结案，须经 finalized + EIP-2935 祖先证明确认后再标 reverted
          const finalCheck = await checkFlashLoopReceiptFinality(eng, rpc, sender, tx.txHash, tx.nonce, {
            submittedAt: tx.createdAt,
            knownBlock: { number: blockNum, hash: recBlockHash },
          });
          if (finalCheck.state === 'reverted') {
            await markTxFinalizedReverted(eng,
              tx,
              finalCheck.blockNumber ?? blockNum,
              finalCheck.blockHash ?? recBlockHash,
              finalCheck.gasUsed ?? gasUsedBig?.toString() ?? null,
              finalCheck.effectiveGasPrice ?? effGasBig?.toString() ?? null,
              feeEth,
              '链上交易经 finalized 规范链确认执行回滚（status=0x0）',
            );
          } else if (finalCheck.state === 'confirmed') {
            // P1-11：链尖曾见 status=0x0 但经重组在 finalized 变为 confirmed(0x1)，必须拉取规范块真实成功回执与日志，绝不可复用旧 0x0 回执！
            const canonical = await eng.fetchCanonicalConfirmedReceipt(
              rpc,
              tx.txHash,
              sender,
              {
                blockNumber: finalCheck.blockNumber ?? blockNum,
                blockHash: finalCheck.blockHash ?? recBlockHash,
                gasUsed: finalCheck.gasUsed,
                effectiveGasPrice: finalCheck.effectiveGasPrice,
              },
            );
            eng.simConsecutiveReverts = 0;
            eng.clearBundleNullCounter(tx.id);
            await eng.handleConfirmedTx(
              tx,
              canonical.receipt,
              canonical.blockNumber,
              canonical.blockHash,
              canonical.gasUsed,
              canonical.effectiveGasPrice,
              canonical.feeEth,
              rpc,
              signal,
              'finalized',
              canonical.blockHash,
            );
          } else if (finalCheck.state === 'replaced') {
            const repHash = (finalCheck.replacementTxHash ? finalCheck.replacementTxHash.toLowerCase() : null)
              ?? extractReplacementTxHash(finalCheck.detail);
            eng.store.tx(() => {
              const freshTx = eng.store.getTx(tx.id);
              if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
              const nowMs = eng.now();
              const replaced: FlashLoopTxRecord = {
                ...freshTx,
                status: 'replaced',
                finalityState: 'finalized',
                finalizedBlockHash: finalCheck.blockHash,
                replacementTxHash: repHash,
                error: finalCheck.detail ?? `原 Nonce #${freshTx.nonce} 已被 finalized 规范链上其他交易占号替换`,
                updatedAt: nowMs,
              };
              eng.store.updateTx(replaced);
              eng.store.setMeta(`bundle_null:${freshTx.id}`, null);
              eng.revertUnwindingTargets(replaced, nowMs);
            });
          }
          continue;
        }

        // Stage 1：链尖 confirmed (0x1) -> 写入 finalityState='tip_confirmed' 并立即快速预对冲/预平空
        eng.simConsecutiveReverts = 0;
        eng.clearBundleNullCounter(tx.id);
        await eng.handleConfirmedTx(
          tx,
          receipt,
          blockNum,
          recBlockHash,
          gasUsedBig,
          effGasBig,
          feeEth,
          rpc,
          signal,
          'tip_confirmed',
          null,
        );
        continue;
      }

      const parsedCtx = parseTxContextRecord(curTx.contextJson);
      const rawPending = parsedCtx?.pendingReceipt;
      const pendingReceipt = rawPending !== null && typeof rawPending === 'object'
        && typeof (rawPending as { blockNumber?: unknown }).blockNumber === 'number'
        && typeof (rawPending as { blockHash?: unknown }).blockHash === 'string'
        ? (rawPending as { blockNumber: number; blockHash: string })
        : undefined;
      // Receipt is null：P0-2 (L213) 绝不凭 'latest' nonce 提前判 replaced，统一经 checkApproveReceipt finalized 规范块验证
      const finalCheck = await checkFlashLoopReceiptFinality(eng, rpc, sender, tx.txHash, tx.nonce, {
        submittedAt: tx.createdAt,
        knownBlock: pendingReceipt ? { number: pendingReceipt.blockNumber, hash: pendingReceipt.blockHash } : undefined,
      });
      if (finalCheck.state === 'replaced') {
        const repHash = (finalCheck.replacementTxHash ? finalCheck.replacementTxHash.toLowerCase() : null)
          ?? extractReplacementTxHash(finalCheck.detail);
        eng.store.tx(() => {
          const freshTx = eng.store.getTx(tx.id);
          if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
          const nowMs = eng.now();
          const replaced: FlashLoopTxRecord = {
            ...freshTx,
            status: 'replaced',
            finalityState: 'finalized',
            finalizedBlockHash: finalCheck.blockHash,
            replacementTxHash: repHash,
            error: finalCheck.detail ?? `原 Nonce #${freshTx.nonce} 已被 finalized 规范链上其他交易占号替换`,
            updatedAt: nowMs,
          };
          eng.store.updateTx(replaced);
          eng.store.setMeta(`bundle_null:${freshTx.id}`, null);
          eng.revertUnwindingTargets(replaced, nowMs);
        });
        continue;
      }
      if (finalCheck.state === 'reverted') {
        const gasBig = finalCheck.gasUsed ? BigInt(finalCheck.gasUsed) : null;
        const effBig = finalCheck.effectiveGasPrice ? BigInt(finalCheck.effectiveGasPrice) : null;
        const fee = gasBig !== null && effBig !== null ? scaleBigInt(gasBig * effBig, 18, 6) : null;
        await markTxFinalizedReverted(eng,
          tx,
          finalCheck.blockNumber,
          finalCheck.blockHash,
          finalCheck.gasUsed,
          finalCheck.effectiveGasPrice,
          fee,
          '链上交易经 finalized 规范链确认执行回滚（status=0x0）',
        );
        continue;
      }
      if (finalCheck.state === 'confirmed' && finalCheck.blockNumber !== null && finalCheck.blockHash) {
        const canonical = await eng.fetchCanonicalConfirmedReceipt(
          rpc,
          tx.txHash,
          sender,
          {
            blockNumber: finalCheck.blockNumber,
            blockHash: finalCheck.blockHash,
            gasUsed: finalCheck.gasUsed,
            effectiveGasPrice: finalCheck.effectiveGasPrice,
          },
        );
        eng.simConsecutiveReverts = 0;
        eng.clearBundleNullCounter(tx.id);
        await eng.handleConfirmedTx(
          tx,
          canonical.receipt,
          canonical.blockNumber,
          canonical.blockHash,
          canonical.gasUsed,
          canonical.effectiveGasPrice,
          canonical.feeEth,
          rpc,
          signal,
          'finalized',
          canonical.blockHash,
        );
        continue;
      }

      // Missing log indices alone cannot erase observed execution. Once its block is provably orphaned,
      // the normal expiry/RBF policy can act again.
      if (curTx.error === pendingLoopEvidence && pendingReceipt) {
        const [recorded, finalized] = await rpc.batch([
          { method: 'eth_getBlockByNumber', params: [toQuantity(pendingReceipt.blockNumber), false] },
          { method: 'eth_getBlockByNumber', params: ['finalized', false] },
        ]);
        const hash = recorded?.ok ? (recorded.result as { hash?: unknown } | null)?.hash : null;
        const height = finalized?.ok ? parseHexBigInt((finalized.result as { number?: unknown } | null)?.number) : null;
        const lastPossibleBlock = Math.max(pendingReceipt.blockNumber, curTx.deadlineBlock ?? 0);
        if (typeof hash !== 'string' || !/^0x[\da-f]{64}$/i.test(hash) || lower(hash) === lower(pendingReceipt.blockHash)
          || height === null || height <= BigInt(lastPossibleBlock)) continue;
      }

      // Still pending on finalized chain: alert if an inflight tx carries an abnormally far deadlineBlock
      if (curTx.deadlineBlock !== null && verifiedLatestBlockNum > 0) {
        const farThreshold = Math.max(eng.configState.config.blockDeadlineOffset + 20, 32);
        const blocksRemaining = curTx.deadlineBlock - verifiedLatestBlockNum;
        if (blocksRemaining > farThreshold) {
          const nowMs = eng.now();
          const lastAlert = eng.lastFarDeadlineAlertAt.get(curTx.id) ?? 0;
          if (nowMs - lastAlert >= 60_000) {
            eng.lastFarDeadlineAlertAt.set(curTx.id, nowMs);
            const alertMsg = `【Apyx 循环贷在途交易截止块过远】交易 ${curTx.txHash.slice(0, 12)} 截止块 #${curTx.deadlineBlock} 距当前块 #${verifiedLatestBlockNum} 仍有 ${blocksRemaining} 块（阈值 ${farThreshold} 块），请检查 RPC/WS 节点块高并核查是否需用自取消释放 nonce #${curTx.nonce}`;
            eng.log(alertMsg);
            eng.onAlert?.('apyx-fault', alertMsg);
          }
        }
      }

      // Still pending on finalized chain: apply safe drop criteria only when latestNonce === curTx.nonce
      if (latestNonce === curTx.nonce) {
        if (curTx.submitMode === 'bundle') {
          // P0-2 + P1-5 + P1-D11：私有 Bundle 须经时间戳与边界核验的块高越过截止块/多块窗口末块 + 2 且连续 2 轮**跨块推进且满足时间间隔**的空回执后方可标 dropped
          const bundleEndCandidate = parseTxContextRecord(curTx.contextJson)?.bundleEndBlock;
          const ctxBundleEndBlock = typeof bundleEndCandidate === 'number'
            && Number.isSafeInteger(bundleEndCandidate)
            && bundleEndCandidate > 0
            ? bundleEndCandidate
            : null;
          const bundleExpireBlock = curTx.deadlineBlock ?? ctxBundleEndBlock ?? (curTx.targetBlock !== null ? curTx.targetBlock + 1 : null);
          if (bundleExpireBlock !== null && verifiedLatestBlockNum > 0 && verifiedLatestBlockNum > bundleExpireBlock + 2) {
            const nowMs = eng.now();
            const nullKey = `bundle_null:${curTx.id}`;
            const prev = eng.parseBundleNullState(curTx.id);
            if (!prev) {
              eng.store.setMeta(nullKey, JSON.stringify({ count: 1, lastBlock: verifiedLatestBlockNum, lastAt: nowMs }));
              continue;
            }
            if (verifiedLatestBlockNum <= prev.lastBlock || nowMs - prev.lastAt < eng.bundleNullMinIntervalMs) {
              // 同一块或时间间隔不足，绝不重复累加 bundle_null 计数
              continue;
            }
            const nextCount = prev.count + 1;
            if (nextCount < 2) {
              eng.store.setMeta(nullKey, JSON.stringify({ count: nextCount, lastBlock: verifiedLatestBlockNum, lastAt: nowMs }));
              continue;
            }
            eng.store.tx(() => {
              const freshTx = eng.store.getTx(curTx.id);
              if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
              if (freshTx.submitMode !== 'bundle') return;
              const dropped: FlashLoopTxRecord = {
                ...freshTx,
                status: 'dropped',
                finalityState: 'finalized',
                error: freshTx.deadlineBlock !== null
                  ? `私有 Bundle 未在截止块 #${freshTx.deadlineBlock} 前入选（零 Gas 损耗）`
                  : `私有 Bundle 未在目标块窗口（#${bundleExpireBlock}）入选（零 Gas 损耗）`,
                updatedAt: nowMs,
              };
              eng.store.updateTx(dropped);
              eng.store.setMeta(nullKey, null);
              eng.revertUnwindingTargets(dropped, nowMs);
            });
          }
        } else if (curTx.deadlineBlock !== null) {
          // P0-2：无链上 deadlineBlock 的 private_tx / public_rpc 绝不凭 eth_getTransactionByHash === null 提前判 dropped；
          // 仅当有链上 deadlineBlock、经校验最新块已过 deadlineBlock + 25、finalized 块已越过 deadlineBlock 且不在内存池时才允许标 dropped
          if (verifiedLatestBlockNum > 0 && verifiedLatestBlockNum > curTx.deadlineBlock + 25) {
            const checks = await rpc.batch([
              { method: 'eth_getTransactionByHash', params: [curTx.txHash] },
              { method: 'eth_getBlockByNumber', params: ['finalized', false] },
            ]);
            const finalizedBlockObj = checks[1]?.ok ? checks[1].result as { number?: unknown } | null : null;
            const finalizedNum = Number(parseHexBigInt(finalizedBlockObj?.number) ?? 0n);
            if (checks[0]?.ok && checks[0].result === null && finalizedNum > curTx.deadlineBlock) {
              eng.store.tx(() => {
                const freshTx = eng.store.getTx(curTx.id);
                if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
                const nowMs = eng.now();
                const dropped: FlashLoopTxRecord = {
                  ...freshTx,
                  status: 'dropped',
                  finalityState: 'finalized',
                  error: `交易已过截止块 #${freshTx.deadlineBlock}（finalized=#${finalizedNum}）且不在节点内存池`,
                  updatedAt: nowMs,
                };
                eng.store.updateTx(dropped);
                eng.store.setMeta(`bundle_null:${freshTx.id}`, null);
                eng.revertUnwindingTargets(dropped, nowMs);
              });
            }
          }
        } else if (
          curTx.deadlineBlock === null
          && (curTx.kind === 'operator_repay' || curTx.kind === 'emergency_pause')
        ) {
          // P1-12（严守 L213）：绝不凭 mempool 为空将无 deadlineBlock 交易标 dropped；
          // 若经 private_tx/public_rpc 滞留 >= 120s 且节点查无，发告警并在 <=2 次与 Gas 硬顶内受控同 Nonce 提价 25%+ RBF 双轨追踪
          await maybeRbfStuckNoDeadlineTx(eng, curTx, wallet, vaultAddr, opAddr, verifiedLatestBlockNum, rpc, signal);
        }
      }
    } catch (error) {
      eng.log(`核查在途交易 ${tx.txHash.slice(0, 12)} 失败：${sanitizeFlashLoopError(error)}`);
    }
  }

  // 紧接在同一 reconcileQueue 串行槽内推进 Stage 2：将已到达 finalized 的 tip_confirmed 交易升级终局（P0-1：绝不绕过串行队列）
  await runReconcileTipConfirmedFinality(eng, signal);
  for (const id of eng.restoredSaleUnwinds) {
    if (signal.aborted || eng.closed) break;
    const pos = eng.store.getPosition(id);
    if (pos?.status === 'unwinding') {
      if (eng.store.listUnsettledHedges().some(h => h.positionId === id)
        || eng.store.listPendingExecTxs('live').some(tx => tx.kind === 'deloop' && eng.deloopTxTargetsPosition(tx, id))) continue;
      await eng.resumePositionUnwind(pos, signal);
    }
    eng.restoredSaleUnwinds.delete(id);
  }
  eng.pruneReceiptSearches();
}

/** P1-12：当双轨 RBF 中任一交易在 finalized 规范链确认时，将同 (vault, operator, nonce) 下另一笔仍在途的伴生交易同步收敛为 replaced。 */
export function convergeSiblingNonceInflight(eng: FlashLoopEngineHost, confirmedTx: FlashLoopTxRecord, finalizedBlockHash: string | null, nowMs: number): void {
  const w = confirmedTx.walletAddress ? lower(confirmedTx.walletAddress) : null;
  const o = confirmedTx.operatorAddress ? lower(confirmedTx.operatorAddress) : null;
  if (!w || !o) return;
  const siblings = eng.store.listPendingExecTxs('live', w, o).filter(
    t => t.id !== confirmedTx.id && t.nonce === confirmedTx.nonce,
  );
  for (const sib of siblings) {
    eng.store.updateTx({
      ...sib,
      status: 'replaced',
      finalityState: 'finalized',
      finalizedBlockHash,
      replacementTxHash: confirmedTx.txHash.toLowerCase(),
      error: `同 Nonce #${sib.nonce} 已被规范确认交易 ${confirmedTx.txHash.slice(0, 12)} 替换收敛`,
      updatedAt: nowMs,
    });
  }
}

/** P1-11：按 finalized 规范块强校验 blockHash 与 status=0x1 拉取真实成功回执与费用（优先 eth_getBlockReceipts，其次重查 eth_getTransactionReceipt）。 */
export async function fetchCanonicalConfirmedReceipt(eng: FlashLoopEngineHost,
  rpc: RpcClient,
  txHash: string,
  sender: string,
  finalCheck: {
    blockNumber: number;
    blockHash: string;
    gasUsed?: string | null;
    effectiveGasPrice?: string | null;
  },
  acceptReceipt?: (receipt: RpcTxReceipt) => boolean,
): Promise<{
  receipt: RpcTxReceipt;
  blockNumber: number;
  blockHash: string;
  gasUsed: bigint | null;
  effectiveGasPrice: bigint | null;
  feeEth: number | null;
  fromRpc: boolean;
}> {
  const expectedHashLower = finalCheck.blockHash.toLowerCase();
  const txHashLower = txHash.toLowerCase();
  const isMatchingSuccess = (r: unknown): r is RpcTxReceipt => {
    if (!r || typeof r !== 'object') return false;
    const rec = r as RpcTxReceipt;
    const statusOk = rec.status === '0x1' || rec.status === '0x01';
    const blkHashOk = typeof rec.blockHash === 'string' && rec.blockHash.toLowerCase() === expectedHashLower;
    const blkNumParsed = parseHexBigInt(rec.blockNumber);
    const blkNumOk = blkNumParsed !== null && Number(blkNumParsed) === finalCheck.blockNumber;
    return statusOk && blkHashOk && blkNumOk && matchesLoopReceipt(rec, txHashLower, sender) && (!acceptReceipt || acceptReceipt(rec));
  };

  let fullReceipt: RpcTxReceipt | null = null;
  try {
    const blkReceipts = await rpc.request('eth_getBlockReceipts', [toQuantity(finalCheck.blockNumber)]);
    if (Array.isArray(blkReceipts)) {
      const matched = blkReceipts.find(isMatchingSuccess);
      if (matched) fullReceipt = matched;
    }
  } catch {
    // fall through to eth_getTransactionReceipt
  }

  if (!fullReceipt) {
    try {
      const single = await rpc.request('eth_getTransactionReceipt', [txHash]);
      if (isMatchingSuccess(single)) {
        fullReceipt = single;
      }
    } catch {
      // fall through to synthesized receipt
    }
  }

  const fromRpc = fullReceipt !== null;
  if (!fullReceipt) {
    fullReceipt = {
      transactionHash: txHash,
      from: sender,
      blockNumber: toQuantity(finalCheck.blockNumber),
      blockHash: expectedHashLower,
      status: '0x1',
      gasUsed: finalCheck.gasUsed ? toQuantity(BigInt(finalCheck.gasUsed)) : undefined,
      effectiveGasPrice: finalCheck.effectiveGasPrice ? toQuantity(BigInt(finalCheck.effectiveGasPrice)) : undefined,
    };
  }

  const gasUsed = parseHexBigInt(fullReceipt.gasUsed) ?? (finalCheck.gasUsed ? BigInt(finalCheck.gasUsed) : null);
  const effectiveGasPrice = parseHexBigInt(fullReceipt.effectiveGasPrice)
    ?? (finalCheck.effectiveGasPrice ? BigInt(finalCheck.effectiveGasPrice) : null);
  const feeEth = gasUsed !== null && effectiveGasPrice !== null
    ? scaleBigInt(gasUsed * effectiveGasPrice, 18, 6)
    : null;

  return {
    receipt: fullReceipt,
    blockNumber: finalCheck.blockNumber,
    blockHash: expectedHashLower,
    gasUsed,
    effectiveGasPrice,
    feeEth,
    fromRpc,
  };
}

/**
 * P1-12：无 deadlineBlock 交易（operator_repay / emergency_pause）经 private_tx / public_rpc 滞留 >= 120s
 * 且最新 nonce 未推进、节点内存池查无时的受控同 Nonce RBF 替换（最多 2 次，提价 >= 25%，严格在单笔 Gas 硬顶内，双轨追踪不删原行）。
 */
async function maybeRbfStuckNoDeadlineTx(eng: FlashLoopEngineHost,
  curTx: FlashLoopTxRecord,
  wallet: FlashLoopWalletFile,
  vaultAddr: string,
  opAddr: string,
  latestBlockNum: number,
  rpc: RpcClient,
  signal: AbortSignal,
): Promise<void> {
  const STUCK_RBF_AGE_MS = 120_000;
  const MAX_STUCK_RBF_ATTEMPTS = 2;
  const nowMs = eng.now();
  if (nowMs - curTx.createdAt < STUCK_RBF_AGE_MS) return;

  // 同一 Nonce 若已有双轨在途交易，仅以该 Nonce 最新创建的一笔为锚点检查是否已满 120s，避免每拍重复触发
  const sameNonceInflight = eng.store
    .listPendingExecTxs('live', vaultAddr, opAddr)
    .filter(t => t.nonce === curTx.nonce);
  if (sameNonceInflight.length === 0) return;
  let latestForNonce = sameNonceInflight[0]!;
  for (const t of sameNonceInflight) {
    if (t.createdAt > latestForNonce.createdAt || (t.createdAt === latestForNonce.createdAt && t.id > latestForNonce.id)) {
      latestForNonce = t;
    }
  }
  if (latestForNonce.id !== curTx.id) return;
  if (nowMs - latestForNonce.createdAt < STUCK_RBF_AGE_MS) return;

  const mempoolReplies = await rpc.batch([
    { method: 'eth_getTransactionByHash', params: [curTx.txHash] },
  ]);
  if (!mempoolReplies[0]?.ok || mempoolReplies[0].result !== null) return;

  const rbfKey = `stuck_rbf:${vaultAddr}:${opAddr}:${curTx.nonce}`;
  let rbfState: { attempts: number; lastAlertAt: number; lastAttemptAt?: number; lastMaxFeeWei?: string; lastPriorityFeeWei?: string } = {
    attempts: 0,
    lastAlertAt: 0,
  };
  const rawRbf = eng.store.getMeta(rbfKey);
  if (rawRbf) {
    try {
      const parsed = JSON.parse(rawRbf) as Partial<typeof rbfState>;
      if (typeof parsed.attempts === 'number' && Number.isSafeInteger(parsed.attempts) && parsed.attempts >= 0) {
        rbfState.attempts = parsed.attempts;
      }
      if (typeof parsed.lastAlertAt === 'number' && Number.isFinite(parsed.lastAlertAt)) {
        rbfState.lastAlertAt = parsed.lastAlertAt;
      }
      if (typeof parsed.lastAttemptAt === 'number' && Number.isFinite(parsed.lastAttemptAt)) {
        rbfState.lastAttemptAt = parsed.lastAttemptAt;
      }
      if (typeof parsed.lastMaxFeeWei === 'string') rbfState.lastMaxFeeWei = parsed.lastMaxFeeWei;
      if (typeof parsed.lastPriorityFeeWei === 'string') rbfState.lastPriorityFeeWei = parsed.lastPriorityFeeWei;
    } catch {
      // ignore malformed meta
    }
  }

  const alertedThisTick = nowMs - rbfState.lastAlertAt >= STUCK_RBF_AGE_MS;
  if (alertedThisTick) {
    eng.onAlert?.(
      'apyx-fault',
      `【Apyx 循环贷无截止块交易滞留告警】${curTx.kind} 交易 ${curTx.txHash.slice(0, 12)}（Nonce #${curTx.nonce}）滞留超 120s 且节点内存池查无（已发 RBF ${rbfState.attempts}/${MAX_STUCK_RBF_ATTEMPTS} 次）`,
    );
    rbfState.lastAlertAt = nowMs;
    eng.store.setMeta(rbfKey, JSON.stringify(rbfState));
  }

  if (rbfState.attempts >= MAX_STUCK_RBF_ATTEMPTS) return;
  // P2-39：即使上次 RBF 被通道确定性拒绝（不再处于 inflight），仍按 lastAttemptAt 严格执行 120s 冷却防连击
  if (typeof rbfState.lastAttemptAt === 'number' && nowMs - rbfState.lastAttemptAt < STUCK_RBF_AGE_MS) return;
  if (eng.closed || eng.draining || signal.aborted) return;
  const liveWallet = eng.ensureWalletOnDisk(wallet);
  if (!liveWallet) return;

  let prevMaxFeeWei = rbfState.lastMaxFeeWei && /^\d+$/.test(rbfState.lastMaxFeeWei) ? BigInt(rbfState.lastMaxFeeWei) : 0n;
  let prevPriorityFeeWei = rbfState.lastPriorityFeeWei && /^\d+$/.test(rbfState.lastPriorityFeeWei) ? BigInt(rbfState.lastPriorityFeeWei) : 0n;
  if (curTx.contextJson) {
    try {
      const parsedCtx = JSON.parse(curTx.contextJson) as { maxFeePerGasWei?: unknown; maxPriorityFeePerGasWei?: unknown };
      if (typeof parsedCtx.maxFeePerGasWei === 'string' && /^\d+$/.test(parsedCtx.maxFeePerGasWei)) {
        const v = BigInt(parsedCtx.maxFeePerGasWei);
        if (v > prevMaxFeeWei) prevMaxFeeWei = v;
      }
      if (typeof parsedCtx.maxPriorityFeePerGasWei === 'string' && /^\d+$/.test(parsedCtx.maxPriorityFeePerGasWei)) {
        const v = BigInt(parsedCtx.maxPriorityFeePerGasWei);
        if (v > prevPriorityFeeWei) prevPriorityFeeWei = v;
      }
    } catch {
      // ignore
    }
  }
  const cfg = eng.configState.config;
  const staticTipWei = BigInt(Math.round(cfg.priorityFeeGwei * 1e9));
  // 至少提价 25%+（无基数时以静态优先费或 5 gwei * 1.25 起步）
  const baseTipForBump = prevPriorityFeeWei > 0n ? prevPriorityFeeWei : (staticTipWei > 5_000_000_000n ? staticTipWei : 5_000_000_000n);
  const minPriorityFeeWei = (baseTipForBump * 125n + 99n) / 100n;
  const minMaxFeePerGasWei = prevMaxFeeWei > 0n ? (prevMaxFeeWei * 125n + 99n) / 100n : undefined;
  const nextAttempt = rbfState.attempts + 1;

  try {
    let signedHash: Hex;
    let signedRaw: Hex;
    let signedMaxFee: string;
    let signedPriorityFee: string;
    let nextCtxJson: string;

    if (curTx.kind === 'emergency_pause') {
      const plan = await planFlashLoopOperatorTx(
        rpc,
        vaultAddr,
        opAddr,
        flashLoopExpectedCodeHash(liveWallet),
        { kind: 'emergency_pause' },
        {
          maxGasGwei: cfg.maxGasGwei,
          urgentGas: true,
          priorityFeeGwei: cfg.priorityFeeGwei,
          nonceOverride: curTx.nonce,
          minPriorityFeeWei,
          ...(minMaxFeePerGasWei !== undefined ? { minMaxFeePerGasWei } : {}),
          dynamicFee: {
            urgency: 'emergency',
            dynamicEnabled: true,
            staticPriorityFeeWei: staticTipWei,
            ethPriceUsd: eng.resolveEthPriceUsd(),
          },
        },
      );
      if (eng.closed || eng.draining || signal.aborted || !eng.wallet || !eng.ensureWalletOnDisk(eng.wallet)) return;
      const signed = signFlashLoopOperatorTx(plan, liveWallet.operatorPrivateKey);
      signedHash = signed.hash;
      signedRaw = signed.raw;
      signedMaxFee = signed.maxFeePerGas;
      signedPriorityFee = signed.maxPriorityFeePerGas;
      const pauseCtx: EmergencyPauseTxContext = {
        kind: 'emergency_pause',
        rbfForTxId: curTx.id,
        rbfAttempt: nextAttempt,
        maxFeePerGasWei: signedMaxFee,
        maxPriorityFeePerGasWei: signedPriorityFee,
      };
      nextCtxJson = JSON.stringify(pauseCtx);
    } else {
      const plan = await planFlashLoopSelfCancelTx(rpc, opAddr, {
        nonce: curTx.nonce,
        maxGasGwei: cfg.maxGasGwei,
        minPriorityFeeWei,
        ...(minMaxFeePerGasWei !== undefined ? { minMaxFeePerGasWei } : {}),
        staticPriorityFeeWei: staticTipWei,
        ethPriceUsd: eng.resolveEthPriceUsd(),
      });
      if (eng.closed || eng.draining || signal.aborted || !eng.wallet || !eng.ensureWalletOnDisk(eng.wallet)) return;
      const signed = signFlashLoopSelfCancelTx(plan, liveWallet.operatorPrivateKey);
      signedHash = signed.hash;
      signedRaw = signed.raw;
      signedMaxFee = signed.maxFeePerGas;
      signedPriorityFee = signed.maxPriorityFeePerGas;
      const cancelCtx: OperatorRepayTxContext = {
        kind: 'operator_repay',
        repayAssetsRaw: '0',
        repaySharesRaw: '0',
        maxAssetsInRaw: '0',
        preDebtUsdcRaw: '0',
        preBorrowSharesRaw: '0',
        rbfForTxId: curTx.id,
        rbfAttempt: nextAttempt,
        isSelfCancel: true,
        maxFeePerGasWei: signedMaxFee,
        maxPriorityFeePerGasWei: signedPriorityFee,
      };
      nextCtxJson = JSON.stringify(cancelCtx);
    }

    const rbfNowMs = eng.now();
    const rbfRec: FlashLoopTxRecord = {
      id: randomUUID(),
      kind: curTx.kind,
      mode: 'live',
      positionId: null,
      status: 'inflight',
      finalityState: 'pending',
      finalizedBlockHash: null,
      replacementTxHash: null,
      txHash: signedHash,
      nonce: curTx.nonce,
      targetBlock: latestBlockNum > 0 ? latestBlockNum + 1 : curTx.targetBlock,
      blockNumber: null,
      blockHash: null,
      submitMode: curTx.submitMode,
      routerMode: null,
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: null,
      debtDeltaUsdc: curTx.kind === 'operator_repay' ? 0 : null,
      apyDelta: null,
      walletAddress: vaultAddr,
      operatorAddress: opAddr,
      deadlineBlock: null,
      contextJson: nextCtxJson,
      error: null,
      createdAt: rbfNowMs,
      updatedAt: rbfNowMs,
    };
    eng.store.tx(() => {
      eng.store.insertTx(rbfRec);
      eng.store.setMeta(rbfKey, JSON.stringify({
        attempts: nextAttempt,
        lastAlertAt: rbfNowMs,
        lastAttemptAt: rbfNowMs,
        lastMaxFeeWei: signedMaxFee,
        lastPriorityFeeWei: signedPriorityFee,
      }));
    });

    const submitRes = await submitFlashLoopTransaction({
      rawTx: signedRaw,
      txHash: signedHash,
      nonce: curTx.nonce,
      targetBlockNumber: latestBlockNum > 0 ? latestBlockNum + 1 : (curTx.targetBlock ?? 1),
      submitMode: curTx.submitMode,
      builderEndpoints: cfg.builderEndpoints,
      identityPrivateKey: flashLoopIdentityPrivateKey(liveWallet),
      fallbackRpc: curTx.submitMode === 'public_rpc' ? rpc : undefined,
      blockSpan: 1,
      fetchImpl: eng.fetchImpl,
      signal,
      now: eng.now,
    });
    eng.recordSubmitOutcome({
      txRec: rbfRec,
      submitRes,
      rejectedErrorFallback: `${curTx.kind} RBF 替换交易被全部通道确定性拒绝`,
      unknownErrorFallback: `${curTx.kind} RBF 替换交易投递结果不确定，保留同 Nonce 双轨追踪`,
      revertDeloopTargets: false,
    });
    eng.log(
      `已为滞留 ${curTx.kind} 交易 ${curTx.txHash.slice(0, 12)}（Nonce #${curTx.nonce}）发出第 ${nextAttempt} 次同 Nonce RBF（${curTx.kind === 'emergency_pause' ? '重发 emergencyPause' : '0-ETH 自转取消'}，新哈希 ${signedHash.slice(0, 12)}）`,
    );
  } catch (rbfErr) {
    const errDetail = sanitizeFlashLoopError(rbfErr);
    eng.log(`无截止块交易 ${curTx.txHash.slice(0, 12)}（Nonce #${curTx.nonce}）RBF 跳过/受限：${errDetail}`);
    if (alertedThisTick) {
      eng.onAlert?.(
        'apyx-fault',
        `【Apyx 循环贷 RBF 提价受限告警】${curTx.kind} 交易 ${curTx.txHash.slice(0, 12)}（Nonce #${curTx.nonce}）未能签发达标 RBF（未消耗配额 ${rbfState.attempts}/${MAX_STUCK_RBF_ATTEMPTS}）：${errDetail}`,
      );
    }
  }
}

/** P0-1：对外 Stage 2 入口同样经 reconcileQueue 串行收编，严禁与 handleConfirmedTx 并发竞争。 */
export function reconcileTipConfirmedFinality(eng: FlashLoopEngineHost, signal: AbortSignal): Promise<void> {
  const next = eng.reconcileQueue.then(
    () => runReconcileTipConfirmedFinality(eng, signal),
    () => runReconcileTipConfirmedFinality(eng, signal),
  );
  eng.reconcileQueue = next.catch(() => undefined);
  return next;
}

/**
 * P0-1 + P0-2 (L213 Stage 2)：后台持续追踪所有 tip_confirmed 交易直至 finalized + EIP-2935 祖先证明（须在 reconcileQueue 内调用）。
 * - 良性重组重入新规范块：平滑更新 blockNumber/blockHash 继续等待 finalized；
 * - 未获 finalized 证明前**绝不**终态标 reverted/reorged 或在 deadlineBlock 内误平空单；
 * - 仅当 deadlineBlock !== null && latestNum > deadlineBlock + 2 && eth_getTransactionByHash === null（已过链上截止块且不在内存池、物理不可再成功）时，
 *   立即触发安全级熔断与孤儿空单平清保护，同时保留 finalityState='tip_confirmed' 继续追踪直至 finalized 核实规范占号交易！
 */
async function runReconcileTipConfirmedFinality(eng: FlashLoopEngineHost, signal: AbortSignal): Promise<void> {
  if (!eng.wallet || eng.closed || signal.aborted) return;
  const wallet = eng.ensureWalletOnDisk(eng.wallet);
  if (!wallet) return;
  const vaultAddr = flashLoopVaultAddress(wallet);
  const opAddr = flashLoopOperatorAddress(wallet);
  const tipTxs = eng.store.listTipConfirmedTxs('live', vaultAddr, opAddr);
  if (tipTxs.length === 0) return;

  const rpc = eng.createExecutionRpc(wallet, signal);
  // P0-4：本轮先逐笔核查所有 tip_confirmed 交易；confirmed 立刻晋升 finalized，reverted/replaced 先收集后按 nonce DESC, createdAt DESC 倒序统一回滚，
  // 避免多笔连续重组时后一笔快照覆盖前一笔恢复的仓位账本！
  const pendingReorgs: Array<{
    tx: FlashLoopTxRecord;
    outcome: 'reverted' | 'replaced';
    blockHash: string | null;
    replacementTxHash: string | null;
    detail: string;
  }> = [];

  for (const tx of tipTxs) {
    if (signal.aborted || eng.closed) break;
    const fresh = eng.store.getTx(tx.id);
    if (!fresh || fresh.status !== 'confirmed' || fresh.finalityState !== 'tip_confirmed') continue;
    const sender = lower(fresh.operatorAddress ?? opAddr);
    try {
      const finalRes = await checkFlashLoopReceiptFinality(eng, rpc, sender, fresh.txHash, fresh.nonce, {
        submittedAt: fresh.createdAt,
        knownBlock: fresh.blockNumber !== null && fresh.blockHash
          ? { number: fresh.blockNumber, hash: fresh.blockHash }
          : undefined,
      });

      if (finalRes.state === 'confirmed') {
        const finalBlkNum = finalRes.blockNumber;
        const finalBlkHash = finalRes.blockHash ? finalRes.blockHash.toLowerCase() : null;
        const freshBlkHash = fresh.blockHash ? fresh.blockHash.toLowerCase() : null;
        const blockChanged = finalBlkNum !== fresh.blockNumber
          || (freshBlkHash !== null && finalBlkHash !== null && finalBlkHash !== freshBlkHash)
          || !freshBlkHash;

        if (blockChanged || unverifiedTip(fresh)) {
          if (finalBlkNum === null || !finalBlkHash) {
            eng.tipProbeFailedTxIds.add(fresh.id);
            continue;
          }
          const canonical = await eng.fetchCanonicalConfirmedReceipt(
            rpc,
            fresh.txHash,
            sender,
            {
              blockNumber: finalBlkNum,
              blockHash: finalBlkHash,
              gasUsed: finalRes.gasUsed,
              effectiveGasPrice: finalRes.effectiveGasPrice,
            },
            needsLoopSettlement(fresh) ? r => completeSettlement(eng.settlementFor(fresh, r)) : undefined,
          );
          if (signal.aborted || eng.closed) break;
          const recBlkNum = parseHexBigInt(canonical.receipt.blockNumber);
          const recBlkHash = typeof canonical.receipt.blockHash === 'string'
            ? canonical.receipt.blockHash.toLowerCase()
            : null;
          if (
            !canonical.fromRpc
            || canonical.blockNumber !== finalBlkNum
            || canonical.blockHash !== finalBlkHash
            || (recBlkNum !== null && Number(recBlkNum) !== finalBlkNum)
            || recBlkHash !== finalBlkHash
          ) {
            eng.tipProbeFailedTxIds.add(fresh.id);
            if (needsLoopSettlement(fresh)) eng.deferLoopEvidence(fresh, null, finalBlkNum, finalBlkHash);
            eng.log(
              `交易 ${fresh.txHash.slice(0, 12)} 良性重组直达 finalized 块 #${finalBlkNum}，但拉取规范完整回执失败或块信息不一致，保留 tip_confirmed 下拍重试`,
            );
            continue;
          }
          if (!syncBenignReorgReceipt(eng, fresh, canonical.receipt, canonical.blockNumber, canonical.blockHash, vaultAddr)) {
            eng.tipProbeFailedTxIds.add(fresh.id);
            continue;
          }
        }

        eng.tipOrphanedTxIds.delete(fresh.id);
        eng.tipProbeFailedTxIds.delete(fresh.id);
        eng.store.tx(() => {
          const latest = eng.store.getTx(fresh.id);
          if (!latest || latest.finalityState !== 'tip_confirmed') return;
          const resolvedBlockNumber = finalBlkNum ?? latest.blockNumber;
          const resolvedBlockHash = finalBlkHash ?? latest.blockHash;
          eng.store.updateTx({
            ...latest,
            finalityState: 'finalized',
            finalizedBlockHash: resolvedBlockHash,
            blockNumber: resolvedBlockNumber,
            blockHash: resolvedBlockHash,
            updatedAt: eng.now(),
          });
          eng.store.setMeta(`early_reorg_guard:${latest.id}`, null);
          eng.store.setMeta(`stuck_rbf:${vaultAddr}:${opAddr}:${latest.nonce}`, null);
          eng.convergeSiblingNonceInflight(latest, resolvedBlockHash, eng.now());
          // 链尖已平足的部分撤押可能因同 nonce 接手单仍在途而暂留 unwinding。
          // 终局只补仓位状态，绝不在此重发对冲或覆盖人工处置。
          if (latest.kind === 'deloop') {
            for (const pos of eng.store.listActivePositions('live')) {
              if (pos.status !== 'unwinding' || pos.closeTxHash !== latest.txHash || !eng.provedSale(pos)?.allocation
                || eng.store.getMeta(`late_open_sale:${pos.id}`) || eng.store.getMeta(`manual_short_close:${pos.id}`)
                || eng.store.getMeta(`manual_sale_unwind:${saleUnwindTarget(pos)}`)) continue;
              const closed = BigInt(pos.closedCollateralApyRaw);
              if (closed >= BigInt(pos.collateralApyRaw)) continue;
              const gap = sub(cumulativeUnwindForCollateral(pos, closed), pos.unwoundHedgeQty);
              if (cmp(gap, '0') < 0 || (!isZero(gap) && !partialSaleRemainder(pos, gap, eng.hedger.lastRules()))) continue;
              eng.finishSaleUnwind(pos);
            }
          }
          // P0-2（L213）：关联链上交易到达 finalized 后（并在清理 deloop_applied 快照前），收口等待终局结仓的 unwinding 实盘仓位
          if (latest.kind === 'deloop' || latest.kind === 'operator_repay' || latest.kind === 'open') {
            for (const pos of eng.store.listActivePositions('live')) {
              if (pos.status !== 'unwinding' || eng.store.getMeta(`late_open_sale:${pos.id}`)) continue;
              eng.tryFinalizePosition(pos.id, false);
            }
          }
          // P2-37：同时涵盖 tip_confirmed 与 inflight 低 nonce 前驱，防低 nonce 尚未终局前过早删除高 nonce 快照
          const pendingTipPredecessor = tipTxs.some(lowerTx => lowerTx.nonce < latest.nonce
            && (lowerTx.kind === 'open' || lowerTx.kind === 'operator_repay' || lowerTx.kind === 'deloop')
            && eng.store.getTx(lowerTx.id)?.finalityState === 'tip_confirmed');
          const pendingInflightPredecessor = eng.store.listPendingExecTxs('live', vaultAddr, opAddr).some(lowerTx =>
            lowerTx.nonce < latest.nonce
            && (lowerTx.kind === 'open' || lowerTx.kind === 'operator_repay' || lowerTx.kind === 'deloop'));
          if (!pendingTipPredecessor && !pendingInflightPredecessor && !eng.store.getMeta(`reorg_conflict:${latest.id}`) && !eng.store.getMeta(`reorg_followup:${latest.id}`)) {
            eng.store.setMeta(`deloop_applied:${latest.id}`, null);
            eng.store.setMeta(`repay_applied:${latest.id}`, null);
          }
        });
        continue;
      }

      if (finalRes.state === 'reverted' || finalRes.state === 'replaced') {
        eng.tipOrphanedTxIds.delete(fresh.id);
        eng.tipProbeFailedTxIds.delete(fresh.id);
        pendingReorgs.push({
          tx: fresh,
          outcome: finalRes.state,
          blockHash: finalRes.blockHash,
          replacementTxHash: (finalRes.replacementTxHash ? finalRes.replacementTxHash.toLowerCase() : null)
            ?? extractReplacementTxHash(finalRes.detail),
          detail: finalRes.detail ?? `交易 ${fresh.txHash.slice(0, 12)} 遭遇链上重组并在 finalized 规范链变为 ${finalRes.state}`,
        });
        continue;
      }

      // 尚未到达 finalized：在链尖探测良性重入或已过期短重组孤立
      if (fresh.blockNumber !== null && fresh.blockHash) {
        const probe = await rpc.batch([
          { method: 'eth_getTransactionReceipt', params: [fresh.txHash] },
          { method: 'eth_getBlockByNumber', params: [toQuantity(fresh.blockNumber), false] },
          { method: 'eth_getBlockByNumber', params: ['latest', false] },
          { method: 'eth_getTransactionByHash', params: [fresh.txHash] },
        ]);
        if (!probe[0]?.ok || !probe[1]?.ok || !probe[2]?.ok) {
          eng.tipProbeFailedTxIds.add(fresh.id);
          continue;
        }
        eng.tipProbeFailedTxIds.delete(fresh.id);
        const rec = probe[0].result as RpcTxReceipt | null;
        const oldCanon = probe[1].result as { hash?: unknown } | null;
        const latestBlk = probe[2].result as { number?: unknown; timestamp?: unknown } | null;
        const rawLatestNum = Number(parseHexBigInt(latestBlk?.number) ?? 0n);
        const rawLatestTsSec = parseHexBigInt(latestBlk?.timestamp);
        const rawLatestTsMs = rawLatestTsSec !== null && rawLatestTsSec > 0n && rawLatestTsSec <= BigInt(Number.MAX_SAFE_INTEGER) / 1000n
          ? Number(rawLatestTsSec) * 1000
          : null;
        let latestNum = 0;
        if (rawLatestNum > 0 && rawLatestTsMs !== null) {
          const nowMs = eng.now();
          const prevHttp = eng.lastVerifiedHttpBlock;
          const seenHeight = prevHttp?.blockNumber ?? 0;
          const maxHeight = prevHttp
            ? prevHttp.blockNumber + Math.ceil(Math.max(0, nowMs - prevHttp.observedAtMs) / 12_000) + MAX_RPC_HEAD_JUMP_BLOCKS
            : undefined;
          if (vaultHeadIsCurrent(rawLatestNum, rawLatestTsMs, nowMs, seenHeight, maxHeight)) {
            latestNum = rawLatestNum;
          }
        }

        if (rec && typeof rec === 'object') {
          if (!matchesLoopReceipt(rec, fresh.txHash, sender)) {
            eng.tipProbeFailedTxIds.add(fresh.id);
            continue;
          }
          const newBlkBig = parseHexBigInt(rec.blockNumber);
          const newBlkHash = typeof rec.blockHash === 'string' ? rec.blockHash.toLowerCase() : null;
          const okStat = rec.status === '0x1' || rec.status === '0x01';
          if (okStat && newBlkBig !== null && newBlkHash && (Number(newBlkBig) !== fresh.blockNumber || newBlkHash !== fresh.blockHash)) {
            // P1-10：良性重组重入新规范块：校验新块规范哈希后重解 rec.logs 并在单事务内原子修正 fl_txs 与 fl_positions
            const newCanon = await rpc.batch([{ method: 'eth_getBlockByNumber', params: [toQuantity(newBlkBig), false] }]);
            const newCanonObj = newCanon[0]?.ok ? newCanon[0].result as { hash?: unknown } | null : null;
            if (newCanonObj && typeof newCanonObj.hash === 'string' && newCanonObj.hash.toLowerCase() === newBlkHash) {
              eng.tipOrphanedTxIds.delete(fresh.id);
              if (!syncBenignReorgReceipt(eng, fresh, rec, Number(newBlkBig), newBlkHash, vaultAddr)) {
                eng.tipProbeFailedTxIds.add(fresh.id);
              }
            } else {
              eng.tipOrphanedTxIds.add(fresh.id);
            }
            continue;
          }
          if (okStat && newBlkHash && newBlkHash === fresh.blockHash.toLowerCase()) {
            const canonMatch = Boolean(oldCanon && typeof oldCanon.hash === 'string' && oldCanon.hash.toLowerCase() === fresh.blockHash.toLowerCase());
            if (canonMatch) {
              eng.tipOrphanedTxIds.delete(fresh.id);
              if (unverifiedTip(fresh) && !syncBenignReorgReceipt(eng, fresh, rec, fresh.blockNumber, fresh.blockHash, vaultAddr)) {
                eng.tipProbeFailedTxIds.add(fresh.id);
              }
            } else eng.tipOrphanedTxIds.add(fresh.id);
            continue;
          }
          if (!okStat && newBlkBig !== null && newBlkHash && newBlkHash !== fresh.blockHash) {
            eng.tipOrphanedTxIds.add(fresh.id);
            // P0-1：链尖 0x0 绝不提前终态标 reverted/reorged；仅在超过 deadlineBlock + 2 时启动安全熔断与孤儿空单保护，继续等待 finalized
            if (fresh.deadlineBlock !== null && latestNum > fresh.deadlineBlock + 2) {
              await triggerEarlyReorgProtection(eng,
                fresh,
                `交易 ${fresh.txHash.slice(0, 12)} 短重组后在块 #${Number(newBlkBig)} 回滚（0x0）且已过截止块 #${fresh.deadlineBlock}，已安全熔断并清理孤儿空单（仍追踪至 finalized）`,
                signal,
              );
            }
            continue;
          }
        } else if (
          oldCanon && typeof oldCanon.hash === 'string'
          && oldCanon.hash.toLowerCase() !== fresh.blockHash.toLowerCase()
        ) {
          eng.tipOrphanedTxIds.add(fresh.id);
          if (
            fresh.deadlineBlock !== null
            && latestNum > fresh.deadlineBlock + 2
            && probe[3]?.ok
            && probe[3].result === null
          ) {
            // P0-1：原确认块已孤立 + 已越过 deadlineBlock + 2 + 不在内存池（物理不可能再成功）-> 立即安全熔断并平清孤儿空单，
            // 同时保持 finalityState='tip_confirmed' 继续追踪直至 finalized 核实规范占号交易并回滚账本！
            await triggerEarlyReorgProtection(eng,
              fresh,
              `交易 ${fresh.txHash.slice(0, 12)} 原确认块 #${fresh.blockNumber} 遭遇重组孤立、已过截止块 #${fresh.deadlineBlock} 且不在内存池，已安全熔断并平清孤儿空单（仍追踪至 finalized）`,
              signal,
            );
          }
        }
      }
    } catch (error) {
      eng.tipProbeFailedTxIds.add(fresh.id);
      eng.log(`追踪交易 ${fresh.txHash.slice(0, 12)} finalized 终局性失败：${sanitizeFlashLoopError(error)}`);
    }
  }

  // P0-4：全部查完后按 nonce DESC, createdAt DESC 倒序统一回滚重组交易，确保高 nonce 先回滚、低 nonce 最终还原到最早快照
  if (pendingReorgs.length > 0 && !eng.closed) {
    pendingReorgs.sort((a, b) => (b.tx.nonce - a.tx.nonce) || (b.tx.createdAt - a.tx.createdAt));
    for (const item of pendingReorgs) {
      if (eng.closed) break;
      await eng.handleReorgedTx(
        item.tx,
        item.outcome,
        item.blockHash,
        item.replacementTxHash,
        item.detail,
        signal,
      );
    }
  }
}

/**
 * 检出同模式、同金库且 nonce 严格高于 currentTx 的已确认交易（含 tip_confirmed 与 finalized）中，与目标仓位或整库操作存在写冲突的交易列表。
 */
function findHigherNonceTipConflicts(eng: FlashLoopEngineHost,
  currentTx: FlashLoopTxRecord,
  txVault: string,
  targetPosIds: ReadonlySet<string>,
  currentWholeVault: boolean,
): FlashLoopTxRecord[] {
  if (!txVault) return [];
  const higherConfirmed = eng.store.listConfirmedTxsAfterNonce(
    currentTx.mode,
    txVault,
    currentTx.nonce,
    currentTx.operatorAddress,
  );
  const market = eng.recordedTxMarket(currentTx);
  const conflicts: FlashLoopTxRecord[] = [];
  for (const other of higherConfirmed) {
    if (other.id === currentTx.id) continue;
    if (other.nonce <= currentTx.nonce) continue;
    const otherVault = other.walletAddress ? lower(other.walletAddress) : null;
    if (!otherVault || otherVault !== txVault) continue;
    if (other.kind === 'emergency_pause' || other.kind === 'deploy') continue;
    const otherMarket = eng.recordedTxMarket(other);
    if (market && otherMarket && market !== otherMarket) continue;

    if (other.kind === 'operator_repay') {
      let otherIsSelfCancel = false;
      if (other.contextJson) {
        try {
          const parsed = JSON.parse(other.contextJson) as Partial<OperatorRepayTxContext>;
          otherIsSelfCancel = parsed.isSelfCancel === true;
        } catch {
          otherIsSelfCancel = false;
        }
      }
      if (otherIsSelfCancel) continue;
      conflicts.push(other);
      continue;
    }

    if (other.kind === 'deloop') {
      let otherCtx: Partial<DeLoopTxContext> | null = null;
      if (other.contextJson) {
        try {
          otherCtx = JSON.parse(other.contextJson) as Partial<DeLoopTxContext>;
        } catch {
          otherCtx = null;
        }
      }
      const otherIds = new Set<string>();
      if (other.positionId) otherIds.add(other.positionId);
      if (Array.isArray(otherCtx?.targetPositionIds)) {
        for (const pid of otherCtx.targetPositionIds) otherIds.add(pid);
      }
      const otherRawSnap = eng.store.getMeta(`deloop_applied:${other.id}`);
      if (otherRawSnap) {
        try {
          const parsed = JSON.parse(otherRawSnap) as unknown;
          if (Array.isArray(parsed)) {
            for (const item of parsed as ReorgPositionSnapshot[]) {
              if (item?.positionId) otherIds.add(item.positionId);
            }
          }
        } catch {
          // ignore
        }
      }
      const otherWholeVault = Boolean(otherCtx?.closeAll) || otherIds.size === 0;
      if (otherWholeVault || currentWholeVault) {
        conflicts.push(other);
        continue;
      }
      for (const pid of otherIds) {
        if (targetPosIds.has(pid)) {
          conflicts.push(other);
          break;
        }
      }
      continue;
    }

    if (other.kind === 'open') {
      const otherPosId = other.positionId
        ?? eng.store.getPositionByOpenTxHash(other.txHash)?.id
        ?? null;
      if (otherPosId && targetPosIds.has(otherPosId)) {
        conflicts.push(other);
      }
    }
  }
  return conflicts;
}

export function hasReorgLedgerHold(eng: FlashLoopEngineHost, targetIds: ReadonlySet<string>, vault: string, market: string): boolean {
  for (const pid of targetIds) {
    if (!eng.store.getMeta(`reorg_ledger_hold:${pid}`)) continue;
    const pos = eng.store.getPosition(pid);
    if (pos && eng.positionBelongsToMarket(pos, vault, market)) return true;
  }
  return false;
}

/** Preserve the original snapshots and later transaction identities for manual position reconciliation. */
export function retainReorgConflict(eng: FlashLoopEngineHost,
  tx: FlashLoopTxRecord, vault: string, marketId: string, targetIds: ReadonlySet<string>, conflicts: FlashLoopTxRecord[], reason: string,
): void {
  if (conflicts.length || !eng.store.getMeta(`reorg_conflict:${tx.id}`)) {
    eng.store.setMeta(`reorg_conflict:${tx.id}`, JSON.stringify({ reason, laterTransactions: conflicts.map(other => other.txHash) }));
  }
  for (const other of conflicts) {
    eng.store.setMeta(`reorg_followup:${other.id}`, tx.txHash);
  }
  for (const pid of targetIds) {
    const pos = eng.store.getPosition(pid);
    if (!pos || !eng.positionBelongsToMarket(pos, vault, marketId)) continue;
    const hold = eng.store.getMeta(`reorg_ledger_hold:${pid}`) ?? reason;
    eng.store.setMeta(`reorg_ledger_hold:${pid}`, hold);
    eng.store.updatePosition({ ...pos, status: 'attention', closedAt: null, attentionReason: hold, updatedAt: eng.now() });
  }
}

/**
 * P1-10：良性重组重入新规范块（status=0x1）时重解 rec.logs（PositionAdjusted / Morpho Borrow/Repay/WithdrawCollateral），
 * 对比旧记录在单事务内原子修正 fl_txs 与 fl_positions；若 open 抵押变动超对冲误差阈值（>100 bps）、存在更高 Nonce 并发未终局交易或无法解析新日志，标记 attention + 告警。
 */
function syncBenignReorgReceipt(eng: FlashLoopEngineHost,
  fresh: FlashLoopTxRecord,
  rec: RpcTxReceipt,
  newBlockNumber: number,
  newBlockHash: string,
  vaultAddr: string,
): boolean {
  const sender = fresh.operatorAddress ?? eng.operatorAddress() ?? '';
  if (!matchesLoopReceipt(rec, fresh.txHash, sender)) return false;
  const settlement = eng.settlementFor(fresh, rec);
  if (needsLoopSettlement(fresh) && !completeSettlement(settlement)) {
    eng.deferLoopEvidence(fresh, settlement, newBlockNumber, newBlockHash);
    return false;
  }
  const nowMs = eng.now();
  const gasUsedBig = parseHexBigInt(rec.gasUsed);
  const effGasBig = parseHexBigInt(rec.effectiveGasPrice);
  const feeEth = gasUsedBig !== null && effGasBig !== null
    ? scaleBigInt(gasUsedBig * effGasBig, 18, 6)
    : fresh.feeEth;
  const marketMeta = eng.activeMarketMeta('live');
  const txVault = fresh.walletAddress ? lower(fresh.walletAddress) : lower(vaultAddr);
  let alertText: string | null = null;

  eng.store.tx(() => {
    const latestTx = eng.store.getTx(fresh.id);
    if (!latestTx || latestTx.finalityState !== 'tip_confirmed') return;
    const baseTxUpdate: FlashLoopTxRecord = {
      ...latestTx,
      blockNumber: newBlockNumber,
      blockHash: newBlockHash,
      gasUsed: gasUsedBig?.toString() ?? latestTx.gasUsed,
      effectiveGasPriceWei: effGasBig?.toString() ?? latestTx.effectiveGasPriceWei,
      feeEth,
      contextJson: settlement ? verifiedReceiptContext(latestTx.contextJson ? JSON.parse(latestTx.contextJson) : null, settlement) : latestTx.contextJson,
      error: null,
      updatedAt: nowMs,
    };

    if (latestTx.kind === 'open') {
      const ctx = latestTx.contextJson ? JSON.parse(latestTx.contextJson) as Partial<OpenTxContext> : null;
      const loanDec = ctx?.loanDecimals ?? marketMeta.loanDecimals;
      if (settlement?.kind !== 'open') return;
      const { equity: newEquity, debt: newDebt, collateral: newCol, shares: newShares } = settlement;
      const colNum = scaleBigInt(newCol, APYX_DECIMALS.apyUsd, 6);
      const debtNum = scaleBigInt(newDebt, loanDec, 2);
      const equityNum = scaleBigInt(newEquity, loanDec, 2);
      eng.store.updateTx({ ...baseTxUpdate, debtDeltaUsdc: debtNum, apyDelta: colNum, equityUsdc: equityNum });
      const pos = latestTx.positionId
        ? eng.store.getPosition(latestTx.positionId)
        : eng.store.getPositionByOpenTxHash(latestTx.txHash);

      const marketIdLower = ctx?.marketId ?? (pos ? eng.resolvePositionMarketIdLower(pos) : marketMeta.marketIdLower);
      const targetPosIds = new Set<string>();
      if (pos) targetPosIds.add(pos.id);
      else if (latestTx.positionId) targetPosIds.add(latestTx.positionId);
      const higherConflicts = findHigherNonceTipConflicts(eng, latestTx, txVault, targetPosIds, false);
      if (higherConflicts.length > 0) {
        const conflictSummary = higherConflicts.map(c => `${c.kind}#${c.nonce}(${c.txHash.slice(0, 12)})`).join('、');
        const conflictMsg = `开仓交易 ${latestTx.txHash.slice(0, 12)}（Nonce #${latestTx.nonce}）良性重组重入块 #${newBlockNumber}，但库中已存在更高 Nonce 已确认交易（${conflictSummary}），为防覆盖后续账本已仅同步交易回执并标记 attention 请人工核对`;
        eng.retainReorgConflict(latestTx, txVault, marketIdLower, targetPosIds, higherConflicts, conflictMsg);
        for (const pid of targetPosIds) {
          const targetPos = eng.store.getPosition(pid);
          if (targetPos && targetPos.status !== 'attention') {
            eng.store.updatePosition({
              ...targetPos,
              status: 'attention',
              attentionReason: conflictMsg,
              updatedAt: nowMs,
            });
          }
        }
        alertText = `【Apyx 循环贷良性重组并发冲突告警】${conflictMsg}`;
        return;
      }

      if (!pos) return;
      if (BigInt(pos.closedCollateralApyRaw) > 0n || BigInt(pos.repaidDebtUsdcRaw) > 0n) {
        const reason = '核对开仓回执时发现持仓已部分结清，保留后续仓位账本供人工核对';
        eng.store.updatePosition({ ...pos, status: 'attention', attentionReason: reason, updatedAt: nowMs });
        alertText = reason;
        return;
      }
      const oldCol = BigInt(pos.collateralApyRaw);
      // Older pending records used this exact reason exclusively when suspending an already hedged open.
      const pending = ctx?.pendingReceipt;
      const heldPosition = pending?.openHedgeHoldPositionId;
      const otherHold = eng.store.getMeta(`reorg_ledger_hold:${pos.id}`) ?? eng.store.getMeta(`collateral_sale_hold:${pos.id}`)
        ?? (eng.store.getMeta(`manual_short_close:${pos.id}`) !== null ? manualShortCloseReason(pos) : null);
      const ownsTemporaryHold = pos.status === 'attention' && pos.attentionReason === pendingLoopEvidence
        && latestTx.error === pendingLoopEvidence && latestTx.txHash.toLowerCase() === pos.openTxHash?.toLowerCase()
        && (heldPosition === pos.id || (heldPosition === undefined && typeof pending?.blockHash === 'string')) && !otherHold;
      const colDiff = newCol > oldCol ? newCol - oldCol : oldCol - newCol;
      const colDriftExceedsThreshold = oldCol > 0n && colDiff * 10_000n > oldCol * 100n;
      const entryPriceUsdc = colNum > 0 ? Math.round(((equityNum + debtNum) / colNum) * 1e6) / 1e6 : pos.entryPriceUsdc;
      let driftMsg: string | null = null;
      if (ownsTemporaryHold) {
        const unsettled = eng.store.listUnsettledHedges().some(h => h.positionId === pos.id);
        const hasSavedQty = pending?.openHedgeQty !== undefined || pending?.openUnwoundHedgeQty !== undefined;
        const sameQty = (saved: unknown, current: string) => {
          try { return typeof saved === 'string' && cmp(saved, current) === 0; } catch { return false; }
        };
        const sameHedge = hasSavedQty
          ? sameQty(pending?.openHedgeQty, pos.hedgeQty) && sameQty(pending?.openUnwoundHedgeQty, pos.unwoundHedgeQty)
          : isZero(pos.unwoundHedgeQty) && cmp(pos.hedgeQty, pos.targetHedgeQty) === 0
            && (!isZero(pos.hedgeQty) || ctx?.enableBinanceHedge === false || pos.hedgeRatio === 0);
        if (colDiff !== 0n || !sameHedge || unsettled) {
          const collateral = colDiff === 0n ? '' : `规范抵押量由 ${fromUnits(oldCol)} 变为 ${fromUnits(newCol)} apyUSD，`;
          const hedge = unsettled ? '仍有未结 STRC 委托，' : sameHedge ? '' : '现有 STRC 对冲数量已变或缺少原始记录，';
          driftMsg = `开仓交易 ${latestTx.txHash.slice(0, 12)} 规范回执已补齐，${collateral}${hedge}补证时账面净空 ${sub(pos.hedgeQty, pos.unwoundHedgeQty)} STRC，请核对已有 STRC 对冲`;
        }
      } else if (colDriftExceedsThreshold) {
        driftMsg = `开仓交易 ${latestTx.txHash.slice(0, 12)} 良性重组重入块 #${newBlockNumber} 后抵押量由 ${fromUnits(oldCol)} 变为 ${fromUnits(newCol)} apyUSD（变动超 1% 对冲误差阈值），请核对已有 STRC 对冲`;
      }
      const otherReason = pos.attentionReason !== pendingLoopEvidence ? pos.attentionReason : null;
      eng.store.updatePosition({
        ...pos,
        status: driftMsg || otherHold ? 'attention' : ownsTemporaryHold ? 'hedged' : pos.status,
        equityUsdc: equityNum,
        equityUsdcRaw: newEquity.toString(),
        debtUsdc: debtNum,
        debtUsdcRaw: newDebt.toString(),
        collateralApy: colNum,
        collateralApyRaw: newCol.toString(),
        borrowSharesRaw: newShares.toString(),
        entryPriceUsdc,
        attentionReason: otherReason ?? otherHold ?? driftMsg ?? (ownsTemporaryHold ? null : pos.attentionReason),
        updatedAt: nowMs,
      });
      if (driftMsg) {
        alertText = `【Apyx 循环贷良性重组对冲偏移告警】${driftMsg}`;
      }
      return;
    }

    if (latestTx.kind === 'deloop') {
      const ctx = latestTx.contextJson ? JSON.parse(latestTx.contextJson) as Partial<DeLoopTxContext> : null;
      const marketIdLower = ctx?.marketId ?? marketMeta.marketIdLower;
      const loanDec = ctx?.loanDecimals ?? marketMeta.loanDecimals;
      if (settlement?.kind !== 'deloop') return;
      const { withdrawn: newWithdrawn, assets: newRepaid, shares: newRepaidShares, proceeds: newLoanFromSwap } = settlement;
      const saleReason = collateralSaleIssue(settlement);
      const rawSnap = eng.store.getMeta(`deloop_applied:${latestTx.id}`);
      let snapshots: ReorgPositionSnapshot[] | null = null;
      if (rawSnap) {
        try {
          const parsed = JSON.parse(rawSnap) as unknown;
          if (Array.isArray(parsed) && parsed.length > 0) snapshots = parsed as ReorgPositionSnapshot[];
        } catch {
          snapshots = null;
        }
      }

      if (snapshots?.some(snapshot => {
        const pos = eng.store.getPosition(snapshot.positionId);
        return !pos || !eng.positionBelongsToMarket(pos, txVault, marketIdLower);
      })) {
        eng.store.updateTx({ ...baseTxUpdate, error: '原持仓快照的金库或市场归属不明，需人工核对重组账本' });
        alertText = '循环贷原持仓快照的金库或市场归属不明，已保留仓位供人工核对';
        return;
      }

      const targetPosIds = new Set<string>();
      if (latestTx.positionId) targetPosIds.add(latestTx.positionId);
      if (Array.isArray(ctx?.targetPositionIds)) {
        for (const pid of ctx.targetPositionIds) targetPosIds.add(pid);
      }
      if (snapshots) {
        for (const s of snapshots) targetPosIds.add(s.positionId);
      }
      const higherConflicts = findHigherNonceTipConflicts(eng,
        latestTx,
        txVault,
        targetPosIds,
        Boolean(ctx?.closeAll) || targetPosIds.size === 0,
      );
      if (higherConflicts.length > 0 || eng.hasReorgLedgerHold(targetPosIds, txVault, marketIdLower)) {
        eng.store.updateTx({ ...baseTxUpdate, debtDeltaUsdc: -scaleBigInt(newRepaid, loanDec, 2),
          apyDelta: -scaleBigInt(newWithdrawn, APYX_DECIMALS.apyUsd, 6) });
        if (targetPosIds.size === 0) {
          for (const p of eng.store.listActivePositions(latestTx.mode)) {
            if (eng.positionBelongsToMarket(p, txVault, marketIdLower)) targetPosIds.add(p.id);
          }
        }
        const conflictSummary = higherConflicts.map(c => `${c.kind}#${c.nonce}(${c.txHash.slice(0, 12)})`).join('、');
        const conflictMsg = `平仓交易 ${latestTx.txHash.slice(0, 12)}（Nonce #${latestTx.nonce}）良性重组重入块 #${newBlockNumber}，但库中已存在更高 Nonce 已确认交易（${conflictSummary}），已禁止用低 Nonce 前置快照覆盖仓位账本，仅同步交易回执并标记 attention 请人工核对`;
        eng.retainReorgConflict(latestTx, txVault, marketIdLower, targetPosIds, higherConflicts, conflictMsg);
        alertText = `【Apyx 循环贷良性重组并发冲突告警】${conflictMsg}`;
        return;
      }

      if (!snapshots) {
        eng.store.updateTx(baseTxUpdate);
        const warnMsg = `平仓交易 ${latestTx.txHash.slice(0, 12)} 良性重组重入块 #${newBlockNumber}，无法从新回执 logs 或前置快照完整重算账本，已标记 attention 请人工核对`;
        for (const pid of targetPosIds) {
          const pos = eng.store.getPosition(pid);
          if (pos && pos.status !== 'closed') {
            eng.store.updatePosition({ ...pos, status: 'attention', attentionReason: warnMsg, updatedAt: nowMs });
          }
        }
        alertText = `【Apyx 循环贷良性重组核验告警】${warnMsg}`;
        return;
      }

      const remCols = snapshots.map(s => {
        const pos = eng.store.getPosition(s.positionId);
        const posCol = pos ? BigInt(pos.collateralApyRaw) : 0n;
        const prevClosed = BigInt(s.prevClosedCollateralApyRaw);
        return posCol > prevClosed ? posCol - prevClosed : 0n;
      });
      const totalRemCol = remCols.reduce((a, b) => a + b, 0n);
      const prevSharesList = snapshots.map(s => BigInt(s.prevBorrowSharesRaw));
      const totalPrevShares = prevSharesList.reduce((a, b) => a + b, 0n);
      const countBig = BigInt(snapshots.length);
      let usedWithdrawn = 0n;
      let usedRepaid = 0n;
      let usedShares = 0n;
      let usedSwap = 0n;
      const updatedSnapshots: ReorgPositionSnapshot[] = [];

      for (let i = 0; i < snapshots.length; i++) {
        const s = snapshots[i]!;
        const pos = eng.store.getPosition(s.positionId);
        if (!pos) {
          updatedSnapshots.push(s);
          continue;
        }
        const isLast = i === snapshots.length - 1;
        const remCol = remCols[i]!;
        const prevShares = prevSharesList[i]!;
        const allocWithdrawn = isLast
          ? newWithdrawn - usedWithdrawn
          : (totalRemCol > 0n ? (newWithdrawn * remCol) / totalRemCol : newWithdrawn / countBig);
        const allocRepaid = isLast
          ? newRepaid - usedRepaid
          : (totalRemCol > 0n ? (newRepaid * remCol) / totalRemCol : newRepaid / countBig);
        const allocShares = isLast
          ? newRepaidShares - usedShares
          : (totalPrevShares > 0n
            ? (newRepaidShares * prevShares) / totalPrevShares
            : (totalRemCol > 0n ? (newRepaidShares * remCol) / totalRemCol : newRepaidShares / countBig));
        const allocSwap = isLast
          ? newLoanFromSwap - usedSwap
          : (totalRemCol > 0n ? (newLoanFromSwap * remCol) / totalRemCol : newLoanFromSwap / countBig);
        usedWithdrawn += allocWithdrawn;
        usedRepaid += allocRepaid;
        usedShares += allocShares;
        usedSwap += allocSwap;

        const posCol = BigInt(pos.collateralApyRaw);
        const prevClosed = BigInt(s.prevClosedCollateralApyRaw);
        const nextClosed = prevClosed + allocWithdrawn > posCol ? posCol : prevClosed + allocWithdrawn;
        const nextRepaid = BigInt(s.prevRepaidDebtUsdcRaw) + allocRepaid;
        const nextBorrowShares = prevShares > allocShares ? prevShares - allocShares : 0n;
        const newSwapNum = scaleBigInt(allocSwap, loanDec, 2);
        const newRepaidNum = scaleBigInt(allocRepaid, loanDec, 2);
        const newNetNum = newSwapNum - newRepaidNum;
        const baseRecomputedPnl = Math.round(((s.prevRealizedPnlUsdc ?? 0) + newNetNum) * 100) / 100;
        const previousClosed = BigInt(pos.closedCollateralApyRaw);
        const reorgHold = saleReason ?? (previousClosed !== nextClosed
          ? `良性重组后撤押量${nextClosed > previousClosed ? '增加' : '减少'}，须核对已平 STRC 数量`
          : (pos.status === 'closed' || (pos.status === 'unwinding' && BigInt(pos.borrowSharesRaw) === 0n)) && nextBorrowShares > 0n
            ? '良性重组后已结仓位仍有债务份额，须核对还款'
            : null);
        const fullFormulaPnl = pos.status === 'closed'
          ? Math.round((baseRecomputedPnl - pos.equityUsdc + eng.computeHedgePnlUsdc(pos) - pos.hedgeFeeUsdc) * 100) / 100
          : baseRecomputedPnl;

        let nextRealizedPnlUsdc: number;
        const hasAppliedRaw = typeof s.appliedSwapUsdcRaw === 'string' && /^\d+$/.test(s.appliedSwapUsdcRaw)
          && typeof s.appliedRepaidUsdcRaw === 'string' && /^\d+$/.test(s.appliedRepaidUsdcRaw);
        if (pos.status === 'closed' && reorgHold) {
          nextRealizedPnlUsdc = baseRecomputedPnl;
        } else if (hasAppliedRaw && pos.realizedPnlUsdc !== null) {
          const oldSwapNum = scaleBigInt(BigInt(s.appliedSwapUsdcRaw!), loanDec, 2);
          const oldRepaidNum = scaleBigInt(BigInt(s.appliedRepaidUsdcRaw!), loanDec, 2);
          const deltaNet = newNetNum - (oldSwapNum - oldRepaidNum);
          const deltaPnl = Math.round((pos.realizedPnlUsdc + deltaNet) * 100) / 100;
          nextRealizedPnlUsdc = Math.abs(deltaPnl - fullFormulaPnl) <= 0.05 ? fullFormulaPnl : deltaPnl;
        } else {
          nextRealizedPnlUsdc = fullFormulaPnl;
        }

        updatedSnapshots.push({
          ...s,
          appliedWithdrawnApyRaw: allocWithdrawn.toString(),
          appliedSwapUsdcRaw: allocSwap.toString(),
          appliedRepaidUsdcRaw: allocRepaid.toString(),
        });

        const holdKey = `collateral_sale_hold:${pos.id}`;
        const currentHold = eng.store.getMeta(holdKey);
        const oldEvidence = ctx as { withdrawnCollateralRaw?: string; collateralSpentRaw?: string | null } | null;
        const ownPendingReason = oldEvidence?.collateralSpentRaw === null && oldEvidence.withdrawnCollateralRaw === newWithdrawn.toString()
          ? collateralSaleIssue({ ...settlement, spent: null }) : null;
        const canRestore = !!ownPendingReason && currentHold === ownPendingReason && pos.attentionReason === ownPendingReason
          && pos.closeTxHash === latestTx.txHash && s.prevStatus !== 'attention' && !s.prevCollateralSaleHold;
        if (reorgHold) {
          if (!currentHold || canRestore) eng.store.setMeta(holdKey, reorgHold);
          alertText = reorgHold;
        } else if (canRestore) {
          eng.store.setMeta(holdKey, null);
          eng.restoredSaleUnwinds.add(pos.id);
        }
        eng.store.updatePosition({
          ...pos,
          ...(reorgHold ? { status: 'attention' as const,
            attentionReason: !canRestore && pos.status === 'attention' && pos.attentionReason ? pos.attentionReason : currentHold && !canRestore ? currentHold : reorgHold,
            closedAt: null }
            : canRestore ? { status: 'unwinding' as const, attentionReason: s.prevAttentionReason, closedAt: null } : {}),
          borrowSharesRaw: nextBorrowShares.toString(),
          closedCollateralApyRaw: nextClosed.toString(),
          repaidDebtUsdcRaw: nextRepaid.toString(),
          realizedPnlUsdc: nextRealizedPnlUsdc,
          updatedAt: nowMs,
        });
      }
      eng.store.updateTx({ ...baseTxUpdate, contextJson: saleReceiptContext({ ...ctx, marketId: marketIdLower }, settlement, newBlockHash, updatedSnapshots),
        debtDeltaUsdc: -scaleBigInt(newRepaid, loanDec, 2), apyDelta: -scaleBigInt(newWithdrawn, APYX_DECIMALS.apyUsd, 6) });
      eng.store.setMeta(`deloop_applied:${latestTx.id}`, JSON.stringify(updatedSnapshots));
      return;
    }

    if (latestTx.kind === 'operator_repay') {
      const ctx = latestTx.contextJson ? JSON.parse(latestTx.contextJson) as Partial<OperatorRepayTxContext> : null;
      if (ctx?.isSelfCancel) {
        eng.store.updateTx({ ...baseTxUpdate, debtDeltaUsdc: 0 });
        return;
      }
      const marketIdLower = ctx?.marketId ?? marketMeta.marketIdLower;
      const loanDec = ctx?.loanDecimals ?? marketMeta.loanDecimals;
      if (settlement?.kind !== 'operator_repay') return;
      const { assets: newRepaidAssets, shares: newRepaidShares } = settlement;
      const rawSnap = eng.store.getMeta(`repay_applied:${latestTx.id}`);
      let snapshots: ReorgPositionSnapshot[] | null = null;
      if (rawSnap) {
        try {
          const parsed = JSON.parse(rawSnap) as unknown;
          if (Array.isArray(parsed)) snapshots = parsed as ReorgPositionSnapshot[];
        } catch {
          snapshots = null;
        }
      }

      if (snapshots?.some(snapshot => {
        const pos = eng.store.getPosition(snapshot.positionId);
        return !pos || !eng.positionBelongsToMarket(pos, txVault, marketIdLower);
      })) {
        eng.store.updateTx({ ...baseTxUpdate, error: '原持仓快照的金库或市场归属不明，需人工核对重组账本' });
        alertText = '循环贷原持仓快照的金库或市场归属不明，已保留仓位供人工核对';
        return;
      }

      const targetPosIds = new Set<string>();
      if (snapshots) {
        for (const s of snapshots) targetPosIds.add(s.positionId);
      }
      if (targetPosIds.size === 0) {
        for (const p of eng.store.listActivePositions(latestTx.mode)) {
          if (eng.positionBelongsToMarket(p, txVault, marketIdLower)) targetPosIds.add(p.id);
        }
      }
      const archived = eng.archivedRepayPositions(txVault, marketIdLower);
      for (const p of archived.owned) targetPosIds.add(p.id);
      const higherConflicts = findHigherNonceTipConflicts(eng,
        latestTx,
        txVault,
        targetPosIds,
        snapshots === null,
      );
      const allocationIssue = eng.repaymentAllocationIssue(ctx, snapshots, archived, newRepaidAssets, newRepaidShares);
      if (allocationIssue) {
        eng.store.updateTx({ ...baseTxUpdate, debtDeltaUsdc: -scaleBigInt(newRepaidAssets, loanDec, 2), error: allocationIssue });
        if (!eng.store.getMeta(`repay_archived_review:${latestTx.id}`)) {
          eng.store.setMeta(`repay_archived_review:${latestTx.id}`, JSON.stringify(archived));
        }
        eng.retainReorgConflict(latestTx, txVault, marketIdLower, targetPosIds, higherConflicts, allocationIssue);
        alertText = allocationIssue;
        return;
      }
      if (higherConflicts.length > 0 || eng.hasReorgLedgerHold(targetPosIds, txVault, marketIdLower)) {
        eng.store.updateTx({ ...baseTxUpdate, debtDeltaUsdc: -scaleBigInt(newRepaidAssets, loanDec, 2) });
        const conflictSummary = higherConflicts.map(c => `${c.kind}#${c.nonce}(${c.txHash.slice(0, 12)})`).join('、');
        const conflictMsg = `operatorRepay 交易 ${latestTx.txHash.slice(0, 12)}（Nonce #${latestTx.nonce}）良性重组重入块 #${newBlockNumber}，但库中已存在更高 Nonce 已确认交易（${conflictSummary}），已禁止用低 Nonce 前置快照覆盖仓位账本，仅同步交易回执并标记 attention 请人工核对`;
        eng.retainReorgConflict(latestTx, txVault, marketIdLower, targetPosIds, higherConflicts, conflictMsg);
        alertText = `【Apyx 循环贷良性重组并发冲突告警】${conflictMsg}`;
        return;
      }

      if (!snapshots) {
        eng.store.updateTx({ ...baseTxUpdate, debtDeltaUsdc: -scaleBigInt(newRepaidAssets, loanDec, 2) });
        const warnMsg = `operatorRepay 交易 ${latestTx.txHash.slice(0, 12)} 良性重组重入块 #${newBlockNumber}，无法从新回执 logs 或前置快照完整重算还债账本，已标记 attention`;
        for (const pid of targetPosIds) {
          const pos = eng.store.getPosition(pid);
          if (pos && pos.status !== 'closed') {
            eng.store.updatePosition({ ...pos, status: 'attention', attentionReason: warnMsg, updatedAt: nowMs });
          }
        }
        alertText = `【Apyx 循环贷良性重组核验告警】${warnMsg}`;
        return;
      }

      eng.store.updateTx({
        ...baseTxUpdate,
        debtDeltaUsdc: -scaleBigInt(newRepaidAssets, loanDec, 2),
      });
      const allocations = repaymentAllocations(snapshots, newRepaidAssets, newRepaidShares);
      for (let i = 0; i < snapshots.length; i++) {
        const s = snapshots[i]!;
        const pos = eng.store.getPosition(s.positionId);
        if (!pos) continue;
        const prevShares = BigInt(s.prevBorrowSharesRaw);
        const { assets: allocRepaid, shares: allocShares } = allocations[i]!;
        if (s.prevStatus === 'closed' && prevShares > 0n) {
          eng.applyArchivedDebtRepay(pos, s, allocRepaid, allocShares, loanDec, nowMs);
          continue;
        }
        const remainingShares = prevShares > allocShares ? prevShares - allocShares : 0n;
        const basePnl = allocRepaid === 0n ? s.prevRealizedPnlUsdc
          : Math.round(((s.prevRealizedPnlUsdc ?? 0) - scaleBigInt(allocRepaid, loanDec, 2)) * 100) / 100;
        const reopenedDebt = (pos.status === 'closed' || (pos.status === 'unwinding' && BigInt(pos.borrowSharesRaw) === 0n)) && remainingShares > 0n;
        const reason = '良性重组后已结仓位仍有债务份额，须核对还款';
        eng.store.updatePosition({
          ...pos,
          ...(reopenedDebt ? { status: 'attention' as const, closedAt: null, attentionReason: reason } : {}),
          borrowSharesRaw: remainingShares.toString(),
          repaidDebtUsdcRaw: (BigInt(s.prevRepaidDebtUsdcRaw) + allocRepaid).toString(),
          realizedPnlUsdc: pos.status === 'closed' && !reopenedDebt && s.prevStatus !== 'closed'
            ? Math.round(((basePnl ?? 0) - pos.equityUsdc + eng.computeHedgePnlUsdc(pos) - pos.hedgeFeeUsdc) * 100) / 100 : basePnl,
          updatedAt: nowMs,
        });
        if (reopenedDebt) alertText = reason;
        if (pos.status === 'unwinding' && prevShares > 0n && remainingShares === 0n) eng.tryFinalizePosition(pos.id, false);
      }
      return;
    }

    eng.store.updateTx(baseTxUpdate);
  });

  if (alertText) {
    eng.onAlert?.('apyx-fault', alertText);
  }
  eng.log(`交易 ${fresh.txHash.slice(0, 12)} 经历良性重组重入规范块 #${newBlockNumber}，已重解日志同步账本并继续追踪 finalized`);
  return true;
}

/**
 * P0-1：已过 deadlineBlock + 2 且不在内存池的短重组孤立提前安全保护（去重仅执行一次，绝不提前终态标 reverted/reorged）。
 */
async function triggerEarlyReorgProtection(eng: FlashLoopEngineHost,
  tx: FlashLoopTxRecord,
  reason: string,
  signal: AbortSignal,
): Promise<void> {
  const guardKey = `early_reorg_guard:${tx.id}`;
  if (eng.store.getMeta(guardKey) === '1') return;
  eng.store.setMeta(guardKey, '1');

  await eng.triggerHalt(`【重组孤立】${reason}`, 'security', tx.mode === 'live' ? 'live' : undefined);

  if (tx.kind === 'open' && tx.positionId) {
    const pos = eng.store.getPosition(tx.positionId);
    if (pos && pos.status !== 'closed') {
      const netShort = sub(pos.hedgeQty, pos.unwoundHedgeQty);
      eng.store.updatePosition({
        ...pos,
        status: 'attention',
        attentionReason: `开仓交易短重组孤立（已过截止块，待 finalized 终局确认），${cmp(netShort, '0') > 0 ? '正自动平清孤儿 Binance STRC 空单' : '请人工核对账本'}：${reason}`,
        updatedAt: eng.now(),
      });
      if (cmp(netShort, '0') > 0) {
        const freshPos = eng.store.getPosition(pos.id)!;
        const issue = eng.hedger.accountIssue(freshPos);
        if (!issue) {
          const unwindRes = await eng.hedger.unwindTo(
            freshPos.id,
            freshPos.hedgeQty,
            eng.configState.config,
            signal,
            undefined,
            true,
          );
          const after = eng.store.getPosition(freshPos.id);
          if (after) {
            eng.store.updatePosition({
              ...after,
              status: 'attention',
              attentionReason: unwindRes.ok
                ? `开仓短重组孤立：已自动平清孤儿 STRC 空单 ${unwindRes.filledQty}（继续追踪至 finalized 确认规范占号）`
                : `开仓短重组孤立：自动平清孤儿空单失败（${unwindRes.attentionReason ?? '未知错误'}），请立即人工处理！`,
              updatedAt: eng.now(),
            });
          }
        }
      }
    }
    return;
  }

  if (tx.kind === 'deloop' || tx.kind === 'operator_repay') {
    const targetIds = new Set<string>();
    if (tx.positionId) targetIds.add(tx.positionId);
    const snapKey = tx.kind === 'deloop' ? `deloop_applied:${tx.id}` : `repay_applied:${tx.id}`;
    const rawSnap = eng.store.getMeta(snapKey);
    if (rawSnap) {
      try {
        const snaps = JSON.parse(rawSnap) as ReorgPositionSnapshot[];
        for (const s of snaps) targetIds.add(s.positionId);
      } catch {
        // ignore
      }
    }
    if (tx.kind === 'deloop' && tx.contextJson) {
      try {
        const ctx = JSON.parse(tx.contextJson) as Partial<DeLoopTxContext>;
        if (Array.isArray(ctx.targetPositionIds)) {
          for (const pid of ctx.targetPositionIds) targetIds.add(pid);
        }
      } catch {
        // ignore
      }
    }
    for (const pid of targetIds) {
      const pos = eng.store.getPosition(pid);
      if (pos) {
        eng.store.updatePosition({
          ...pos,
          status: 'attention',
          attentionReason: `${tx.kind === 'deloop' ? '平仓' : 'operatorRepay'} 交易短重组孤立（待 finalized 确认后自动回滚本地账本）：${reason}`,
          updatedAt: eng.now(),
        });
      }
    }
  }
}

export async function handleReorgedTx(eng: FlashLoopEngineHost,
  tx: FlashLoopTxRecord,
  outcome: 'reverted' | 'replaced',
  finalizedBlockHash: string | null,
  replacementTxHash: string | null,
  reason: string,
  signal: AbortSignal,
): Promise<void> {
  const nowMs = eng.now();
  const haltReasonText = `【重组孤立】${reason}`;
  let orphanOpenUnwind: { positionId: string; netShort: string } | null = null;
  let applied = false;
  let skipSecurityHaltInfo: { txKind: FlashLoopTxRecord['kind']; txHash: string; nonce: number; replacementHash: string; replacementKind: string } | null = null;

  // P2：将 fl_txs 标记 reorged、账本回滚（open/deloop/operator_repay）、前置快照清理与安全熔断落盘合并进单一原子 SQLite 事务，
  // 彻底消除中途崩溃导致「交易已标 reorged 但仓位账本未回滚」的撕裂窗口！
  eng.store.tx(() => {
    const latest = eng.store.getTx(tx.id);
    if (!latest || latest.finalityState === 'reorged') return;
    const normRepHash = replacementTxHash ? replacementTxHash.toLowerCase() : null;

    let isSelfCancelRepay = false;
    if (latest.kind === 'operator_repay' && latest.contextJson) {
      try {
        const parsedCtx = JSON.parse(latest.contextJson) as Partial<OperatorRepayTxContext>;
        isSelfCancelRepay = parsedCtx.isSelfCancel === true;
      } catch {
        isSelfCancelRepay = false;
      }
    }
    const isEmergencyPause = latest.kind === 'emergency_pause';

    let replacedByOwnSameNonceTx: FlashLoopTxRecord | null = null;
    if ((isSelfCancelRepay || isEmergencyPause) && outcome === 'replaced' && normRepHash && latest.walletAddress && latest.operatorAddress) {
      const repTx = eng.store.getTxByHash(normRepHash);
      if (
        repTx
        && repTx.id !== latest.id
        && repTx.mode === latest.mode
        && repTx.nonce === latest.nonce
        && repTx.walletAddress
        && repTx.operatorAddress
        && lower(repTx.walletAddress) === lower(latest.walletAddress)
        && lower(repTx.operatorAddress) === lower(latest.operatorAddress)
        && (!isEmergencyPause || (
          repTx.kind === 'emergency_pause'
          && repTx.status === 'confirmed'
          && repTx.finalityState === 'finalized'
        ))
      ) {
        replacedByOwnSameNonceTx = repTx;
      }
    }

    eng.store.updateTx({
      ...latest,
      status: outcome,
      finalityState: 'reorged',
      finalizedBlockHash,
      replacementTxHash: normRepHash,
      error: reason,
      updatedAt: nowMs,
    });
    eng.store.setMeta(`early_reorg_guard:${latest.id}`, null);

    if (isSelfCancelRepay || (isEmergencyPause && replacedByOwnSameNonceTx)) {
      if (replacedByOwnSameNonceTx) {
        skipSecurityHaltInfo = {
          txKind: latest.kind,
          txHash: latest.txHash,
          nonce: latest.nonce,
          replacementHash: replacedByOwnSameNonceTx.txHash,
          replacementKind: replacedByOwnSameNonceTx.kind,
        };
      } else {
        eng.store.setMeta('halt_reason', haltReasonText);
        eng.store.setMeta('halt_kind', 'security');
        const prevHaltMode = eng.store.getMeta('halt_mode');
        eng.store.setMeta('halt_mode', eng.mode === 'live' || latest.mode === 'live' || prevHaltMode === 'live' ? 'live' : 'observe');
        eng.store.clearRuntimeIntent();
      }
      applied = true;
      return;
    }

    eng.store.setMeta('halt_reason', haltReasonText);
    eng.store.setMeta('halt_kind', 'security');
    const prevHaltMode = eng.store.getMeta('halt_mode');
    eng.store.setMeta('halt_mode', eng.mode === 'live' || latest.mode === 'live' || prevHaltMode === 'live' ? 'live' : 'observe');
    eng.store.clearRuntimeIntent();

    if (latest.kind === 'deloop' || latest.kind === 'operator_repay') {
      const vault = latest.walletAddress ?? eng.vaultAddress() ?? '';
      const ctx = latest.contextJson ? JSON.parse(latest.contextJson) as Partial<DeLoopTxContext> : null;
      const market = ctx?.marketId ?? eng.activeMarketMeta('live').marketIdLower;
      const targetIds = new Set(ctx?.targetPositionIds ?? []);
      if (latest.positionId) targetIds.add(latest.positionId);
      const snapshot = eng.store.getMeta(`${latest.kind === 'deloop' ? 'deloop' : 'repay'}_applied:${latest.id}`);
      if (snapshot) {
        try {
          const rows: unknown = JSON.parse(snapshot);
          if (Array.isArray(rows)) for (const row of rows) if (typeof row?.positionId === 'string') targetIds.add(row.positionId);
        } catch { /* Legacy or malformed snapshots cannot establish a narrower scope. */ }
      }
      const wholeVault = targetIds.size === 0;
      if (wholeVault) {
        for (const pos of eng.store.listActivePositions(latest.mode)) {
          if (eng.positionBelongsToMarket(pos, vault, market)) targetIds.add(pos.id);
        }
      }
      const conflicts = findHigherNonceTipConflicts(eng, latest, lower(vault), targetIds, wholeVault);
      const alreadyHeld = eng.hasReorgLedgerHold(targetIds, vault, market);
      if (conflicts.length || alreadyHeld) {
        const reason = `交易 ${latest.txHash.slice(0, 12)} 重组孤立，同仓另有已确认写入或未核清的重组账目；保留还款、份额、盈亏及执行快照供人工核对`;
        eng.retainReorgConflict(latest, vault, market, targetIds, conflicts, reason);
        applied = true;
        return;
      }
    }

    if (latest.kind === 'open' && latest.positionId) {
      const pos = eng.store.getPosition(latest.positionId);
      if (pos && pos.status !== 'closed') {
        const netShort = sub(pos.hedgeQty, pos.unwoundHedgeQty);
        // P0-1：开仓被 finalized 否定后链上无抵押/无债务，置齐 closedCollateralApyRaw 与 borrowSharesRaw='0'，防止守恒对账误报外部强平
        eng.store.updatePosition({
          ...pos,
          status: 'attention',
          closedCollateralApyRaw: pos.collateralApyRaw,
          borrowSharesRaw: '0',
          attentionReason: `开仓交易遭遇链上重组孤立（finalized 已确认 ${outcome}），${cmp(netShort, '0') > 0 ? '正自动平清孤儿 Binance STRC 空单' : '已清零本地抵押/债务份额，请人工核对后归档'}：${reason}`,
          updatedAt: nowMs,
        });
        if (cmp(netShort, '0') > 0) {
          orphanOpenUnwind = { positionId: pos.id, netShort };
        }
      }
    } else if (latest.kind === 'deloop') {
      const snapKey = `deloop_applied:${latest.id}`;
      const rawSnap = eng.store.getMeta(snapKey);
      let snapshots: ReorgPositionSnapshot[] | null = null;
      if (rawSnap) {
        try {
          const parsed = JSON.parse(rawSnap) as unknown;
          if (Array.isArray(parsed)) snapshots = parsed as ReorgPositionSnapshot[];
        } catch {
          snapshots = null;
        }
      }
      const market = latest.contextJson ? (JSON.parse(latest.contextJson) as Partial<DeLoopTxContext>).marketId : null;
      const txMarket = market ?? eng.activeMarketMeta('live').marketIdLower;
      if (snapshots && snapshots.length > 0) {
        for (const snap of snapshots) {
          const pos = eng.store.getPosition(snap.positionId);
          if (!pos || !eng.positionBelongsToMarket(pos, latest.walletAddress ?? eng.vaultAddress() ?? '', txMarket)) continue;
          eng.store.setMeta(`collateral_sale_hold:${pos.id}`, snap.prevCollateralSaleHold ?? null);
          eng.store.updatePosition({
            ...pos,
            status: 'attention',
            closedCollateralApyRaw: snap.prevClosedCollateralApyRaw,
            repaidDebtUsdcRaw: snap.prevRepaidDebtUsdcRaw,
            borrowSharesRaw: snap.prevBorrowSharesRaw,
            closeTxHash: snap.prevCloseTxHash,
            realizedPnlUsdc: snap.prevRealizedPnlUsdc,
            closedAt: snap.prevClosedAt,
            attentionReason: `平仓交易遭遇链上重组孤立，已回滚本地平仓账本（可能已平空单但链上抵押未撤），请立即人工核对：${reason}`,
            updatedAt: nowMs,
          });
        }
        eng.store.setMeta(snapKey, null);
      } else {
        // A signed cap is not a prior position snapshot. Keep the last ledger and its hedge until the missing allocation is reconciled.
        const ctx = latest.contextJson ? JSON.parse(latest.contextJson) as Partial<DeLoopTxContext> : null;
        const market = ctx?.marketId ?? eng.activeMarketMeta('live').marketIdLower;
        const vault = latest.walletAddress ?? eng.vaultAddress() ?? '';
        const ids = new Set(ctx?.targetPositionIds ?? []);
        if (latest.positionId) ids.add(latest.positionId);
        if (ids.size === 0) for (const pos of eng.store.listActivePositions('live')) ids.add(pos.id);
        for (const pid of ids) {
          const pos = eng.store.getPosition(pid);
          if (!pos || !eng.positionBelongsToMarket(pos, vault, market)) continue;
          const hold = `平仓交易遭遇链上重组孤立且缺少执行前快照，请核对抵押、债务和 STRC 对冲：${reason}`;
          eng.store.setMeta(`collateral_sale_hold:${pid}`, hold);
          eng.store.updatePosition({ ...pos, status: 'attention', closedAt: null, attentionReason: hold, updatedAt: nowMs });
        }
      }
    } else if (latest.kind === 'operator_repay') {
      const snapKey = `repay_applied:${latest.id}`;
      const rawSnap = eng.store.getMeta(snapKey);
      let snapshots: ReorgPositionSnapshot[] | null = null;
      if (rawSnap) {
        try {
          const parsed = JSON.parse(rawSnap) as unknown;
          if (Array.isArray(parsed)) snapshots = parsed as ReorgPositionSnapshot[];
        } catch {
          snapshots = null;
        }
      }
      const market = latest.contextJson ? (JSON.parse(latest.contextJson) as Partial<OperatorRepayTxContext>).marketId : null;
      const txMarket = market ?? eng.activeMarketMeta('live').marketIdLower;
      if (snapshots && snapshots.length > 0) {
        for (const snap of snapshots) {
          const pos = eng.store.getPosition(snap.positionId);
          if (!pos || !eng.positionBelongsToMarket(pos, latest.walletAddress ?? eng.vaultAddress() ?? '', txMarket)) continue;
          eng.store.updatePosition({
            ...pos,
            status: 'attention',
            borrowSharesRaw: snap.prevBorrowSharesRaw,
            repaidDebtUsdcRaw: snap.prevRepaidDebtUsdcRaw,
            realizedPnlUsdc: snap.prevRealizedPnlUsdc,
            closedAt: snap.prevClosedAt ?? null,
            attentionReason: `operatorRepay 交易遭遇链上重组孤立，已回滚本地还债账本，请人工核对：${reason}`,
            updatedAt: nowMs,
          });
        }
        if (snapshots.some(s => s.prevStatus === 'closed' && BigInt(s.prevBorrowSharesRaw) > 0n)) {
          eng.retainReorgConflict(latest, latest.walletAddress ?? eng.vaultAddress() ?? '', txMarket,
            new Set(snapshots.map(s => s.positionId)), [], '历史归档仓的还款已重组孤立；原净盈亏与执行快照已保留，请核对债务份额');
        } else eng.store.setMeta(snapKey, null);
      } else {
        const vaultAddr = latest.walletAddress ? lower(latest.walletAddress) : null;
        for (const pos of eng.store.listActivePositions('live')) {
          if (!eng.positionBelongsToMarket(pos, vaultAddr ?? '', txMarket)) continue;
          eng.store.updatePosition({
            ...pos,
            status: 'attention',
            attentionReason: `operatorRepay 交易遭遇链上重组孤立，请人工核对本地借债账本：${reason}`,
            updatedAt: nowMs,
          });
        }
      }
    }
    applied = true;
  });

  if (!applied) return;

  if (skipSecurityHaltInfo) {
    const info = skipSecurityHaltInfo as { txKind: FlashLoopTxRecord['kind']; txHash: string; nonce: number; replacementHash: string; replacementKind: string };
    const label = info.txKind === 'emergency_pause' ? '伴生应急急停交易' : '伴生自转取消交易';
    eng.log(
      `${label} ${info.txHash.slice(0, 12)}（Nonce #${info.nonce}）在重组后已被本库同 Nonce 己方交易 ${info.replacementHash.slice(0, 12)}（${info.replacementKind}）替代，不改标仓位且不触发安全熔断`,
    );
    return;
  }

  await eng.triggerHalt(haltReasonText, 'security', tx.mode === 'live' ? 'live' : undefined);

  try {
    const openUnwind = orphanOpenUnwind as { positionId: string; netShort: string } | null;
    if (openUnwind && cmp(openUnwind.netShort, '0') > 0) {
      const freshPos = eng.store.getPosition(openUnwind.positionId);
      if (freshPos) {
        const issue = eng.hedger.accountIssue(freshPos);
        if (!issue) {
          const unwindRes = await eng.hedger.unwindTo(
            freshPos.id,
            freshPos.hedgeQty,
            eng.configState.config,
            signal,
            undefined,
            true,
          );
          const after = eng.store.getPosition(freshPos.id);
          if (after) {
            eng.store.updatePosition({
              ...after,
              status: 'attention',
              closedCollateralApyRaw: after.collateralApyRaw,
              borrowSharesRaw: '0',
              attentionReason: unwindRes.ok
                ? `开仓重组孤立：已自动平清孤儿 STRC 空单 ${unwindRes.filledQty}，请核对后人工归档`
                : `开仓重组孤立：自动平清孤儿空单失败（${unwindRes.attentionReason ?? '未知错误'}），请立即人工处理！`,
              updatedAt: eng.now(),
            });
          }
        }
      }
    }
  } finally {
    // 重组账本回滚完成后强制刷新链上仓位（避免同一拍 maintenanceTick 后续守恒对账误用重组前的旧 onchainStatus）
    if (eng.wallet && !eng.closed && !signal.aborted) {
      const refreshed = await eng.refreshWalletOnchainState(signal, true).catch(() => false);
      if (!refreshed) eng.onchainStatus = null;
    }
  }
}
