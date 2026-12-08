# Apyx 安全审计整改与高水位防毒化加固 R3 独立审查记录

- **日期**：2026-12-08
- **目标版本与回滚基线**：目标正式版 **`v0.219.2`**，软件回滚基线 **`v0.219.1`**（`dfe1729a`）。
- **变更范围与提交区间**：
  - 公开仓 `trading-platform`：原审查区间 `702b22b6..cff196bf`（功能基线 `b71dfce0` + R3 首轮修复 `80c940e3` + R3 二轮收口 `cff196bf`），变基至 `origin/main`（`dfe1729a` / `v0.219.1`）后对应提交 `69d4b4d4` → `5ac0fdf2` → `6ec5519d`；
  - 私有合约仓 `hxx344/vault-contracts`（`5df714c`）：外部审计确认 3 份合约 0 漏洞，本批次不改动合约；
  - 改动模块：
    - 后端：`src/apyx/{contracts,cow-eip712,exec-store,exec-engine,hedger,kyber-engine,wallet,flash-loop-watcher,flash-loop-wallet,flash-loop-engine}.ts`
    - 前端：`web/src/{ApyxLoopVaultPanel,ApyxWalletTab}.tsx`
    - 测试与文档：`test/apyx-{cow-eip712,kyber-engine,l205-hedger,wallet-finality,exec,flash-loop-infra,flash-loop-engine,flash-loop-page,page}.test.ts`、`test/helpers/apyx-fixtures.ts`、`web/browser/apyx-vault-binding.test.mjs`、`docs/apyx.md`（§15）、`LESSONS.md`（L223）、`AGENTS.md`、本审查记录。
- **风险等级**：**R3（高风险）** — 涉及 CoW 订单白名单与异常隔离、多 RPC/WS 高水位与截止块规划、Kyber 硬撤单状态回滚与在途互斥、Binance `STRCUSDT` 对冲落库停机及静置 GTX 尽责撤单、Morpho 回执解码与金库防篡改展示。
- **审查方式与结论**：
  - **第 1 轮（双轨高深度独立只读 R3 审查，区间 `702b22b6..b71dfce0`）**：
    - 轨道 A（CoW / Kyber / Hedger / Wallet / UI）：检出 **0 P0 / 3 P1 / 4 P2 / 2 P3**；
    - 轨道 B（FlashLoop Engine / Wallet / Watcher）：检出 **3 P0 / 4 P1 / 2 P2 / 2 P3**。
  - **第 2 轮（轻量独立只读增量复审，区间 `b71dfce0..80c940e3`）**：
    - 20 项首轮问题中 17 项已完全闭环，检出 **0 P0 / 2 P1 / 1 组 P2 测试缺口 / 0 P3**（均集中在运行态 `watcher` 高水位联动与无时间戳 HTTP 读块锚点保护）。
  - **第 3 轮（轻量独立只读增量复审，区间 `80c940e3..cff196bf`）**：
    - 结论：**PASS** — **P0 = 0、P1 = 0、P2 = 0、P3 = 0**，全部首轮与二轮发现及共享契约调用方均确认闭环，满足合入与发布门槛。

## 一、三轮审查发现与闭环清单

| 轮次 / 编号 | 级别 | 位置 | 问题摘要 | 修复与最终复核状态 |
| --- | --- | --- | --- | --- |
| R1 / A-P1-1 | **P1** | `src/apyx/wallet.ts` | 3+ 节点冷启动单节点虚高时 `maybeProbePeerHeads` 后未复核上限，且 `recordHighWatermark` 跳变未清 `corroborated` | **已关闭（`80c940e3`）**：`postProbeCeiling` 复核并剔除离群节点，`delta > maxBlockLag` 重建 `corroborated`，补 3 节点冷启动单测 |
| R1 / A-P1-2 | **P1** | `src/apyx/exec-engine.ts` | `refreshWalletOnchainState` 未拒收超上界虚高块号 | **已关闭（`80c940e3`）**：`readBoundVault` 区分 `headBoundsValid` 与 `headCurrent`，块号回退/超上界/未来时间戳抛 `502 rpc_stale` 清空缓存；仅时间戳陈旧维持 `vault.error` 阻断实盘且不破节流 |
| R1 / A-P1-3 | **P1** | `src/apyx/exec-engine.ts` | `reconcilePendingVaultTxs` 中 `ownConfirmed` 替换 `emergency_pause` 漏重置 CoW `canceling` 单，且 3 条 CoW 分支未检 `hasPendingVaultCancelFor` | **已关闭（`80c940e3`）**：全三条分支补齐条件与 `!hasPendingVaultCancelFor`，以 `finalized` + EIP-2935 证明单测覆盖 |
| R1 / A-P2-1 ~ A-P2-4, A-P3-1 ~ A-P3-2 | **P2/P3** | `hedger.ts`、`kyber-engine.ts`、`wallet.ts`、`exec-engine.ts`、`ApyxLoopVaultPanel.tsx` | `reconcileUnknownHedge` 非终态 GTX 写库失败尽责撤单与 `updatePosition` 落库停机；`syncBuyLadder` 拦在途 `advance_kyber_nonce`/`emergency_pause` 及 `unknown`+`forceAdvanceNonce` 标兄弟单 `canceling`；`onWatermarkHealed` 下调 `vaultReadHistory` 与 `setupWallet(recordHistory=false)`；`replaced` 分支测试；就绪横幅 `anyPinnedFieldMismatch`；`apyUSD` 1-based 档位号 | **全部关闭（`80c940e3` + `cff196bf` 补齐引擎集成与兄弟单断言）** |
| R1 / B-P0-1 | **P0** | `src/apyx/flash-loop-engine.ts` | `FlashLoopStrcHedger` `runLeg` 与 `reconcileUnknownHedge` 静置/非终态 `LIMIT_GTX` 写库失败未尽责撤单 | **已关闭（`80c940e3`）**：两路径均加独立 3s `AbortController` 尽责撤单并补失败路径单测 |
| R1 / B-P0-2 | **P0** | `src/apyx/flash-loop-engine.ts` | `FlashLoopStrcHedger` `updatePosition(targetHedgeQty)` 与 `recoverUnsettledHedges` observe/缺仓 `updateHedge` 写库失败未停机告警 | **已关闭（`80c940e3`）**：补齐 `try/catch` 立即停机与 `【Apyx 循环贷数据库写失败】` 告警及单测 |
| R1 / B-P0-3 & R2-P1-2 | **P0/P1** | `flash-loop-wallet.ts`、`flash-loop-engine.ts`、`flash-loop-watcher.ts` | 多 RPC 共识自愈后引擎双层水位复毒锁死，且运行态 `this.watcher` 单调 `lastBlockNumber` 未同步下调导致永久丢块 | **已关闭（`80c940e3` + `cff196bf`）**：`onWatermarkHealed` 联动 `syncHealedWatermark` 与 `BlockHeadWatcher.resetHighWatermark`，移除复用盲目复毒、`await` 后重读 `vaultSeenHeight`，补齐运行态 `start()` + 真实 watcher 自愈集成测试 |
| R1 / B-P1-1 ~ B-P1-2 & R2-P1-1 | **P1** | `flash-loop-watcher.ts`、`flash-loop-engine.ts` | 陈旧快照、缺失/`0x0` 区块时间戳或 `eth_blockNumber` 回退续期 `lastVerifiedHttpBlock` 经 `getHttpAnchor` 绕过保护误杀健康 WS | **已关闭（`80c940e3` + `cff196bf`）**：`readLatestBlock`、`readFreshLatestBlockNumber` 与 `reconcilePendingTxs` 均拒收 `tsMs === null` 或滞后/超前时间戳，禁止 `eth_blockNumber` 回退续期 `lastVerifiedHttpBlock`，HTTP 轮询保留 `hash: null` 兼顾 R10+P2-2，并补运行态集成测试 |
| R1 / B-P1-3 ~ B-P1-4 | **P1** | `src/apyx/flash-loop-engine.ts` | `updateWalletRpc` 先停旧 WS、`resetBlockHeightState` 清 `pendingBlockNumber`/`onchainStatus`、`saveConfig` 换 `rpcUrls` 重置重启 watcher；开/平仓遇 `deadline_block_too_far` 清缓存复位 watcher，休市/急迫/人工/紧急平仓自动重试一次 | **已关闭（`80c940e3` + `cff196bf` 补齐 `updateWalletRpc`/`saveConfig` 失败与重启断言）** |
| R1 / B-P2-1 ~ B-P2-2, B-P3-1 ~ B-P3-2 | **P2/P3** | `flash-loop-wallet.ts`、`flash-loop-engine.ts` | `planFlashLoopOperatorTx` 提前 `r0`/`r1` 校验防过期块误判 `simulation_reverted`；`BigInt baseFeePerGasWei` 序列化断言；3 个 Morpho 解析器 `.toLowerCase()`；`clearBundleNullCounter` 清理 `lastFarDeadlineAlertAt` | **全部关闭（`80c940e3`）** |

## 二、验证记录

- **变基后最终代码基线（`6ec5519d`，基于 `v0.219.1` / `dfe1729a`）本地实跑验证**：
  - `pnpm check` 通过；
  - `pnpm build:web` 通过；
  - 真实无头 Chrome 浏览器验收 `node --test web/browser/apyx-vault-binding.test.mjs` 1/1 通过（覆盖 `1280×800` 与 `390×844` 双视口、循环贷与 CoW 金库页面三态本机绑定地址优先展示、服务端伪造失配告警、零控制台错误、零 CSP 违规、零横向溢出）；
  - 与 `v0.219.1` 重叠路径的单元与集成测试实跑通过：`test/apyx-exec.test.ts`（含 `v0.219.1` 旧版钱包清理用例与本次全部审计用例）、`test/apyx-wallet-finality.test.ts`、`test/apyx-page.test.ts`；
  - 前置变基基线 `20c007c6` 已实跑通过其余未与 `v0.219.1` 重叠的 Apyx 套件（`apyx-flash-loop-engine` 54/54、`apyx-vault-deploy`、`apyx-cow-eip712`、`apyx-kyber-engine`、`apyx-l205-hedger`、`apyx-flash-loop-infra`、`apyx-auto-resume`），全仓 Linux 套件由 GitHub Actions CI 覆盖。
- **未运行项与环境限制**：
  - 未在真实以太坊主网 RPC / WS、CoW Swap、KyberSwap DSLO 与 Binance 实盘账户上执行真实下单/撤单验证；
  - 本机为 Windows，不在本机执行 POSIX/systemd/安装脚本与 Linux 全仓 CI，由 GitHub Actions Ubuntu CI 覆盖验收。
