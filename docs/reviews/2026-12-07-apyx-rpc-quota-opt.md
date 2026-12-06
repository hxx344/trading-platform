# Apyx 以太坊主网 RPC 降耗优化（Multicall3 合并与状态感知轮询）代码审查记录

- **日期**：2026-12-07
- **目标版本 / 回滚版本**：`v0.196.3` / **`v0.196.2`**（`490eb6ff`，`sudo bash install.sh --version v0.196.2`；本次零数据库、配置、钱包格式、合约字节码、前端与部署脚本变更，仅归属 `executor` 组件，可无损直接回退 `v0.196.2`）
- **风险等级**：**R3（高风险）** — 改动以太坊主网 EOA/Vault 链上状态读取的 Multicall3 聚合封装、执行引擎轮询节流与事件强刷机制、`computeValidToSec` 块时间外推以及自定义执行 RPC 陈旧 fail-closed 门禁。
- **审查方式**：采用 **四轮完全独立上下文隔离 R3 只读审查**（每轮新开独立只读审查子代理）：
  1. 第 1 轮全量对抗审查（发现 P0×1、P1×5、P2×2）→ 变基对齐 `v0.196.1` 并逐项修复与补测试；
  2. 第 2 轮全量复核（确认首轮 P0 及主体 P1/P2 关闭，新发现并发强刷高水位 P1×1 与同代次切态冷却/单飞 P2×1）→ 修复并补齐反向完成顺序及切态回归；
  3. 第 3 轮增量终审确认 **P0 = 0、P1 = 0**，并将 2 条小改动 P2（统一 `invalidateVaultSetupPollState()` 同步清空 `manualOnchainRefreshInflight` 及补齐 `8c`/`8d` 断言）同批收口；
  4. 第 4 轮变基集成复审：因发版前主线合入 `v0.196.2`（`490eb6ff`，含退出卖单快照保护、旧部署占号与最终链核验），变基整合后由新开独立只读子代理逐项核查全部 6 处交汇边界，确认 **P0 = 0、P1 = 0、P2 = 0**。
- **变更范围（基线 `origin/main = 490eb6ff`，`v0.196.2`）**：
  - 新增：`docs/reviews/2026-12-07-apyx-rpc-quota-opt.md`
  - 修改：`src/apyx/abi.ts`、`src/apyx/wallet.ts`、`src/apyx/exec-engine.ts`、`src/apyx/http.ts`、`src/service/apyx.ts`、`contracts/test/ApyxMocks.sol`、`test/apyx-abi.test.ts`、`test/apyx-exec.test.ts`、`docs/apyx.md`

## 一、已核实内容

1. **Multicall3 同块原子合并与容错隔离（D1/D4）**：
   - `ABI_SELECTORS.getEthBalance`（`0x4d2301cc`）经 `test/apyx-abi.test.ts` 与 `ethers.id` 逐字节校验。
   - `readOnchainWalletState`（EOA 3 条 batch，46 CU）与 `readOnchainVaultWalletState`（Vault 4 条 batch，保留每次 `eth_getCode` 字节码强校验，66 CU）均先验 `eth_chainId === 1n` 再解包 Multicall3；核心读取 `allowFailure: false` 且防空 `'0x'` 静默解 0；`getVaultState`/`vault.getEthBalance`/`CR_ORACLE.latestRoundData` 设 `allowFailure: true` 隔离容错，保留 L093 保护（`codeVerified && owner === null` 不累加缺码计数）。
2. **状态感知轮询、单飞与高水位防乱序（D2/D3）**：
   - 保持 `ACTIVE_TICK_MS = 5_000` 挂单/撤单/CoW 查单与 Binance 对冲速度零回归；钱包状态轮询按首帧/缺 Gas/在途链上交易 15s、实盘运行/实盘持仓挂单 20s、页面查看活跃（`GET /api/apyx/exec/state` 须登录会话）30s、无人待机与观察模式 5 分钟动态节流。
   - `refreshWalletOnchainState` 返回本次快照 `{ onchain, vault } | null`，以采样起点记 `lastWalletPollAt`（L049），以单调已落地高水位 `walletPollAppliedSeq` 防止迟到旧响应覆盖新结果同时不误弃先发先回的最新响应/报错（L089/L091），完整兼容 `v0.196.2` 退出卖单的 125/500 乱序快照保护与 `this.onchainWallet !== walletState.onchain` 校验。
   - `accountCowFill` / `applyRemoteCowOrderState` 完整保留 `v0.196.2` 最终链核验、孤儿单与旧归档逻辑，仅在实盘认领成交后透传 `true`；`reconcileTrackingCowOrders`、`runRecoverOnBoot` 与 `reconcilePendingVaultTxs`（`invalidate_orders` 分支）均待整轮对冲/平空推进完成后统一尾随强刷 1 次，绝不阻塞多档并发成交的 Binance 紧急对冲（L049/L054）。
   - `pollVaultSetup` 保持 `ensureStagedSetupOnDisk`（L207）置于节流与单飞之前；`deploying` 跳过 `eth_estimateGas` 按 12s 核验并保留 `eth_getCode` 单项失败报错；手动 `refreshOnchainNow` 具备按 `walletEpoch` 隔离的 10s 冷却、单飞复用与 `untilAborted` 调用方脱钩取消，且手动 `force` 刷新绝不累计 `vaultSetupMissingCount`（L093）；同代次 `staged <-> deploying` 切态（含 `v0.196.2` 节点拒收 `store.tx` 回滚）经 `invalidateVaultSetupPollState()` 统一作废旧单飞与冷却。
3. **实盘安全门禁与退出卖单兼容（D4/D5）**：
   - `start('live')` 强制刷新结合 `beforeAppliedSeq`、停机/中止检查与 `!onchainWallet || onchainWalletError` 实现 502/503 fail-closed 拒启，`computeLiveBlockers` 同步暴露报错；`checkRiskAndMaybeHalt` 增加执行钱包缓存超期门禁（`max(maxRpcStaleSec, 60s)`）与轮询间隙 `maxOracleStaleSec` 内存复核，且位于 `evaluateExitPositions` 之后不误拦减险退出卖单（L084）。
   - `computeValidToSec` 按 `checkedSec - blockSec` 与有界 `elapsedSec ∈ [-5, 120]` 外推块时间并守住 `COW_MIN_TTL_SEC`（60s）底线，退出卖单传入本次实读的 `walletState.vault` 与 `walletState.onchain`；`syncBuyLadder` 保留 `v0.196.2` 的 `dailyLossReason`/`hedger` 检查，并在 Vault 拒签刷新后立即 `break` 中断后续档位并判空 `orderEpoch`，杜绝绕过风控或 `BigInt(null)`。

## 二、四轮独立 R3 审查发现与处置

| 轮次 | 级别 | 位置 | 摘要与处理 |
| --- | --- | --- | --- |
| 第 1 轮 | **P0** | `src/apyx/exec-engine.ts` | `syncBuyLadder` 遇 Vault 拒单经 `maybeRefreshAfterVaultReject` 刷新后未中断循环，后续档位可能绕过 `checkRiskAndMaybeHalt` 或触发 `BigInt(null)` → 已改为 `vaultRejected` 立即 `break` 且对 `orderEpoch` 判空并补齐回归 |
| 第 1 轮 | **P1**（5 条） | `exec-engine.ts` / `service/apyx.ts` / `docs/apyx.md` | (1) `pollVaultSetup` 补单飞+`vaultSetupPollSeq`+手动不累缺码，`refreshOnchainNow` 补独立 10s 冷却与单飞；(2) `refreshOnchainNow`/`pollVaultSetup` 底层仅绑 `ioStopCtrl.signal` 并以 `untilAborted` 脱钩调用方中止，`catch` 忽略中止不污染错误；(3) `start('live')` 报错 fail-closed、`checkRiskAndMaybeHalt` 增钱包陈旧门禁、`computeValidToSec` 限制 `elapsedSec <= 120s`；(4) 成交后强刷移出 `hedgeOpenedPosition`/`unwindAfterSellFill`，改为整轮循环结束后统一强刷 1 次；(5) 变基对齐主线并同步文档回滚版本 → 全部修复并补齐回归 |
| 第 1 轮 | **P2**（2 条） | `exec-engine.ts` / `test/apyx-exec.test.ts` | `deploying` 分支仅在 `codeReadOk` 时清空 `vaultSetupRpcError`；补全 `RPC 降耗回归 D` 并清理临时 `.sha256` 文件 → 全部收口 |
| 第 2 轮 | **P1**（1 条） | `src/apyx/exec-engine.ts` | `refreshWalletOnchainState` 用 `seq !== walletPollSeq` 在并发“先发先回”顺序下会丢弃 `start('live')`/`submitExitSellOrderForPosition` 的最新结果或报错 → 已改为已落地高水位 `walletPollAppliedSeq` 并补反向并发顺序回归 |
| 第 2 轮 | **P2**（1 条） | `src/apyx/exec-engine.ts` | `lastManualOnchainRefresh` 改为按 `walletEpoch` 隔离并在空钱包时早退，`deployVault` 切态清理旧 `staged` 单飞 → 已修复 |
| 第 3 轮 | 终审（`P0=0, P1=0, P2=2, P3=0`） | `exec-engine.ts` / `test/apyx-exec.test.ts` | 确认 `walletPollAppliedSeq` 全 8 种并发组合彻底闭环；指出同代次 `vaultSetup` 切态须同步清空 `manualOnchainRefreshInflight` 并补全 `8c`/`8d` 断言 → 已抽 `invalidateVaultSetupPollState()` 统一收口并补齐测试 |
| 第 4 轮 | 变基集成复审（`P0=0, P1=0, P2=0, P3=1`） | `origin/main (v0.196.2)..HEAD` | 逐项核查与 `v0.196.2`（`490eb6ff`）全部 6 处交汇边界（退出卖单 125/500 快照、`start('live')`、`deployVault` 回滚、最终链成交核验与 `invalidate_orders`、`syncBuyLadder`、`wallet.ts` 自动合并）均零回归；同步本审查记录至 `v0.196.2` 基线与 `v0.196.3` 目标版本 |

## 三、验证证据

- **已运行（变基到 `v0.196.2` `490eb6ff` 并以真实 EVM `world.settle()` 收口测试后实跑）**：
  - `git diff --check origin/main..HEAD`：退出码 `0`
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：退出码 `0`
  - `pnpm build:web`（`vite v8.2.2`）：退出码 `0`
  - `node --test --test-reporter=dot test/apyx-abi.test.ts test/apyx-alerts.test.ts test/apyx-backfill-budget.test.ts test/apyx-cow-eip712.test.ts test/apyx-deploy-nonce.test.ts test/apyx-legacy-deploy.test.ts test/apyx-page.test.ts test/apyx-vault-contract.test.ts test/apyx-wallet-finality.test.ts test/apyx.test.ts`：全部通过（0 失败）
  - `node --test --test-reporter=dot test/apyx-exec.test.ts`：**85/85 通过**（0 失败，0 跳过；含 `v0.196.2` 全部最终链/旧部署/125-500 退出卖单快照用例、真实 `@ethereumjs/vm` `MockMulticall3` 与新增 `RPC 降耗回归 A/B/C/D`）
  - `node --test --test-isolation=none --test-reporter=dot test/executor-modules.test.ts`：全部通过（0 失败）
- **未运行**：
  - 本机为 Windows，不运行 Linux POSIX/systemd 安装验收（交由分支与主线 Ubuntu CI 验证）
  - 真实以太坊主网 Alchemy RPC 实测、真实 CoW OrderBook API 主网发单与真实 Binance `STRCUSDT` 账户实盘闭环
