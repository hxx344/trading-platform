# Apyx 双引擎更新自动恢复与 `apyUSD` 通用无特征循环贷金库（做法 A）代码审查记录

- **日期**：2026-12-07
- **目标版本 / 回滚版本**：`v0.202.0` / **`v0.201.1`**（`3f45dc7b`，`sudo bash install.sh --version v0.201.1`；两套 SQLite 库均**不升版**——`APYX_EXEC_SCHEMA_VERSION = 2`、`FLASH_LOOP_SCHEMA_VERSION = 1`；历史 3 元组 `apyx-flash-loop-wallet.json` 启动时 fail-closed 拒启但**绝不删除磁盘原文件**，`runtime_intent` 键与 `'direct'` 配置均向后兼容，可无损回滚至 `v0.201.1`）
- **风险等级**：**R3（高风险）** — 同时涵盖两大资金与合约隐私核心改动：
  1. **双引擎更新/重启安全自动恢复**：为 `ApyxExecEngine`（`apxUSD` CoW）与 `ApyxFlashLoopEngine`（`apyUSD` 循环贷）引入零 schema 迁移的持久化 `runtime_intent`、启动门禁预检、瞬态退避重试、活跃仓保护、零 ETH `drain()` 保护、L205 锁占与 L207 全链路吊销，以及 `POST /api/apyx/{exec,flash-loop}/cancel-auto-resume` 取消接口与页面状态提示。
  2. **`apyUSD` 循环贷私有合约仓隔离（做法 A）**：对齐 `v0.199.0` CoW 通用金库拆分，彻底移除公开仓全部 6 个旧 `ApyxFlashLoopVault` 合约源码/Mock/编译/字节码/部署文件及一键部署向导，接入私有合约仓 `hxx344/vault-contracts`（提交 `e54a6d3`）的通用无特征 `MorphoLoopVault.sol`（`profile.json` + `expectedCodeHash` + `marketId` + 两批同块 `{ from: operator/owner }` 隐私读 + 7 项静态护栏 + 逐路由白名单 `setRouter` + `Direct` 只读基准 + 浏览器本机 5 元组固定 `tp:apyx:flash-loop-binding:v2` 与动态懒加载逐字节核对）。
- **审查方式**：采用 **6 轮完全独立上下文隔离 R3 只读审查**（每轮新开独立只读子代理，聚焦当前差异与关联边界）：
  - **第 1 轮（双路并行：后端与自动恢复 + 前端与隐私安全）**：共发现 1 P0 + 9 P1 + 5 P2 + 3 P3 → 全部修复并补回归测试。
  - **第 2 轮（全面复审）**：确认前端 5 项发现（`#9–#13`）100% 关闭且零回归；后端定位 4 P1 + 3 P2 + 2 P3 → 全部修复并补回归测试。
  - **第 3 轮（独立复审）**：确认第 2 轮全部关闭，另定位 2 P1 + 1 P2 + 2 P3 → 全部修复并补回归测试。
  - **第 4 轮（增量签字审查）**：确认第 3 轮 4 项关闭，定位急停抢占预检 1 P1 + 2 P2 + 1 P3 → 全部修复并补 `ApyxFlashLoopEngine.vaultEmergencyPause` 用例。
  - **第 5 轮（增量签字审查）**：确认第 4 轮 4 项本身闭合，顺着中止信号链新挖出 1 P1（`flash-loop-engine.ts` 部分平仓 `unwindShort` 中止后未检查返回值即误写回 `hedged`）与 1 P2（`queuedCfgP` 成功触发 `saveConfig` 自身 `blockAutoResume` 掩蔽了 `vaultEmergencyPause` 的 `finalizePreempt`）→ 全部修复并补回归测试。
  - **第 6 轮（最终放行审查）**：**PASS（0 P0 / 0 P1 / 0 P2 / 0 P3）**，确认全部 2 项彻底关闭、全文件实盘 `hedger` 调用点安全且无新引入缺陷。
- **变更范围（基线 `origin/main = 3f45dc7b`，`v0.201.1`）**：
  - 删除（6 项）：`contracts/ApyxFlashLoopVault.sol`、`contracts/test/ApyxFlashLoopMocks.sol`、`scripts/apyx-flash-loop-compile.ts`、`src/apyx/flash-loop-artifact.ts`、`src/apyx/flash-loop-deploy.ts`、`test/apyx-flash-loop-contract.test.ts`
  - 新增（7 项）：`src/apyx/flash-loop-codec.ts`、`web/src/ApyxLoopVaultPanel.tsx`、`web/src/apyx-flash-loop-binding.ts`、`web/src/apyx-flash-loop-intent.ts`、`test/apyx-auto-resume.test.ts`、`test/apyx-flash-loop-codec.test.ts`、`docs/reviews/2026-12-07-apyx-auto-resume-and-flash-loop-privacy.md`
  - 修改（23 项）：`src/apyx/{contracts,exec-engine,exec-store,exec-types,flash-loop-engine,flash-loop-router,flash-loop-store,flash-loop-types,flash-loop-wallet,hedger,http}.ts`、`src/service/apyx.ts`、`scripts/dev-apyx.ts`、`web/src/{ApyxFlashLoopTab,ApyxPage,ApyxTradeTab,DomainTradeRecovery}.tsx`、`web/src/apyx-flash-loop-form.ts`、`web/browser/loading.test.mjs`、`test/{apyx-flash-loop-engine,apyx-flash-loop-infra,apyx-flash-loop-page}.test.ts`、`docs/{apyx,frontend}.md`

## 一、已核实核心安全与资金边界

1. **公开仓零旧循环贷合约特征与跨仓真实 EVM 一致性**：
   - 公开仓 `src/`、`web/src/`、`web/dist/*.js`、`scripts/`、`contracts/` 经全量正则扫描与 `web/browser/loading.test.mjs` 强校验：**零** `ApyxFlashLoopVault`、`ApyxCowVault`、`flash-loop-artifact`、`flash-loop-deploy`、`FLASH_LOOP_CREATION_CODE`、`FLASH_LOOP_RUNTIME_CODE` 残留；`contracts/` 仅保留 `MevExecutor.sol` 与 `contracts/test/Mocks.sol`。
   - 以 `solc 0.8.30` 离线编译私有仓 `D:\vault-contracts\contracts\MorphoLoopVault.sol`（`e54a6d3`）并部署至真实 `@ethereumjs/vm`（chainId `1`，runtime `codeHash = 0x83891ca7639fecc5847106d39a0d501d5e378cfbefc0d41a955c6b06b5f64e47`），逐项核实：匿名读取 revert `NotAuthorized()`、授权 `{ from: owner/operator }` 两批同块读 `getState()`/`getPositionState()`/`getMarketParams()`/`isRouterAllowed()`、全套冷钱包 `buildFlashLoopOwnerCalldata` 与 `verifyFlashLoopVaultIntent` 逐字节一致、真实 `executeFlashLoop` / `executeDeLoop` 与 `PositionAdjusted` 日志解码、`emergencyPause` 与 `withdrawToken` 全链路通过。
2. **双引擎自动恢复 R3 门禁与 L089/L091/L202/L205/L207 保护**：
   - `runtime_intent` 全程经 `enqueueLifecycle` 串行并受 `(controlEpoch, walletEpoch)` 保护；全链路网络 `await` 前后均复核 L207 磁盘热钱包，删盘吊销立即经 `purgeRevokedWalletMemory()` 清空内存私钥与 `latestQuote`、递增 `walletEpoch`、清除 `runtime_intent` 并收敛为 `blocked`。
   - `emergencyCancel` / `vaultEmergencyPause` 仅在对全新（`isFreshCommandRequest` 严格匹配两套引擎各自 `inFlightCommands` 键格式与已落库命令）且参数同步预检合法的请求上抢占中止在途 `pendingAutoResume`，且通过 `.finally(finalizePreempt)` + 外层 `catch` 保证即使 RPC 失败也必然收敛为 `blocked`、清空 `runtime_intent` 并释放 `busy()` / `busySymbols()`，绝不残留僵尸 `pending`。
   - `recoverOnBoot` / `ApyxHedger.recoverUnsettledHedges` / `FlashLoopStrcHedger.runLeg` 严格遵守 `AbortSignal`：中止时不误标健康仓 `attention` 或 `halted`，且循环贷部分平仓 `unwindShort` 在中止或失败后保留 `status === 'unwinding'`（绝不误写回 `hedged` 丢失超额空单）。
   - `vaultSeenHeight` 以字符串复合键 `vault|owner|codeHash|marketId` 存入 `Map`（替代 `WeakMap<FlashLoopWalletFile>`，避免每次读盘新对象失效），防旧块回滚与伪造高度；`setupWallet` 失败不污染 `vaultSeenHeight`。
3. **路由白名单、Direct 只读基准与前端防篡改边界**：
   - `Direct` 仅作只读基准（`executable: false`, `routerAddress: null`），`routerPreference` 仅允许 `'auto' | 'paraswap' | 'pendle'`（接口拒收 `'direct'` 返回 `400`，旧库 `'direct'` 在内存平滑折算为 `'auto'` 不改写 SQLite）；移除 ParaSwap `partner=apyx`。
   - 浏览器本机 5 元组绑定（`tp:apyx:flash-loop-binding:v2`）独立于服务端配置，动态分包 `apyx-flash-loop-intent.ts` 仅在进入循环贷冷钱包核验时按需加载；Safe JSON 导出标题与文件名全部中性化为 `Vault · <action>` / `vault-<slug>-safe.json`。

## 二、6 轮独立 R3 审查发现与处置摘要

| 轮次 | 范围 | 级别 | 关键发现与闭环处置 |
| --- | --- | --- | --- |
| 第 1 轮（并行 2 路） | 后端自动恢复 + 私有仓迁移 + 前端安全 | 1 P0 / 9 P1 / 5 P2 / 3 P3 | 修复 L207 `pendingAutoResume` 删盘不转 `blocked`、并发 `cancelAutoResume` 抢跑、自动平仓缺签名前复核、动态分包与 Safe JSON 中性化、Direct 拒收与 `flBoundFundingBlocker` 等全部 18 项 |
| 第 2 轮 | 全量复审（前端 + 后端） | 前端 0 遗留；后端 4 P1 / 3 P2 / 2 P3 | 修复 `vaultSeenHeight` `WeakMap` 读盘失效、自动平仓 `executeDeLoopInternal` 签名前卫兵、`runBootRecovery` 中止安全、`exec-engine.vaultEmergencyPause` 抢占、`setupWallet` `409 market_mismatch` 顺序、统一 `findForeignLiveState` 与报价中止/纪元保护 |
| 第 3 轮 | 独立复审 | 2 P1 / 1 P2 / 2 P3 | 修复 `hedger.ts` `recoverUnsettledHedges` 缺失 `signal.aborted` 守卫、`emergencyCancel`/`vaultEmergencyPause` 失败或重放残留僵尸 `pending`、`runLeg` 发单前中止守卫、`setupWallet` 失败误写 `recordHeight`、`purgeRevokedWalletMemory` 清理 `latestQuote` |
| 第 4 轮 | 增量签字审查 | 1 P1 / 2 P2 / 1 P3 | 修复 `flash-loop-engine.ts` `isFreshCommandRequest` 未对齐 `${subject}\0${requestId}` 键格式与双引擎去除 `.trim()` 键偏差、收紧 `emergencyCancel` `validSessionPrecheck` 正则对齐 `requireSessionIdToken`、`!persisted && signal.aborted` 提前返回，并补全双引擎急停重放/并发冲突/RPC 失败测试 |
| 第 5 轮 | 增量签字审查 | 1 P1 / 1 P2 / 0 P3 | 修复 `flash-loop-engine.ts` `runBootRecovery` 与 `reconcileTxReceipt` 忽略 `unwindShort` 返回值导致中止后误将 `unwinding` 写回 `hedged`；消除 `test/apyx-auto-resume.test.ts` 中 `queuedCfgP` 掩蔽 `finalizePreempt` 并新增部分平仓中止回归用例 |
| 第 6 轮（终审） | 最终放行复核 | **PASS（0 P0 / 0 P1 / 0 P2 / 0 P3）** | 确认最后 2 项彻底关闭、全文件 `hedger` 实盘调用点安全、无新引入缺陷，放行发布 `v0.202.0` |

## 三、验证证据

- **已运行（本机 Windows，最终源码稳定后实跑）**：
  - 跨仓真实 `@ethereumjs/vm` 验证（编译 `D:\vault-contracts\contracts\MorphoLoopVault.sol` `e54a6d3` 与本仓 `flash-loop-{codec,wallet}` + `apyx-flash-loop-intent` 实盘对拍）：`CROSS_REPO_MORPHO_VM_VERIFICATION_PASS`
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过
  - `pnpm build:web`（`vite`）：通过（零错误）
  - 零泄漏扫描（`src/`、`web/src/`、`web/dist/`、`scripts/`、`contracts/`）与 `web/browser/loading.test.mjs`：通过（0 匹配 / 全部通过）
  - `deploy/component-digests.mjs`：通过
  - 全套 Apyx 与跨模块测试（`test/apyx-auto-resume.test.ts`、`test/apyx-flash-loop-{codec,engine,infra,page}.test.ts`、`test/apyx-exec.test.ts` 及全部其他 `test/apyx-*.test.ts`、`test/architecture.test.ts`、`test/read-view.test.ts`、`test/executor-modules.test.ts`、`web/test/page-transport.test.mjs`）：全部通过
  - 实机 Chromium 双视口浏览器验收（`scripts/dev-apyx.ts --port 4768` 已配置与 `--port 4769 --unconfigured` 未配置，`1280×800` 与 `390×844`）：全部通过（`#/apyx/flash-loop` 与 `#/apyx/trade` 零 console/pageerror/CSP 报错、零非图表 `[style]`、零 `ApyxFlashLoopVault` 与一键部署残余、Direct 只读参考口径、5 元组本地门禁与 `profile.json` 导入/固定/重设、Owner 卡片 3/4/5 逐字节核对与中性 `Vault · setRouter` Safe JSON、17 项高级动作抽屉、双视口无横向溢出）
  - `git diff --check origin/main`：通过
- **Linux CI 验证**：
  - 本机为 Windows，不运行 Linux POSIX 权限测试、bash 安装脚本（`deploy/test-install.sh`）与 systemd 验收；分支推送后在 GitHub Actions Ubuntu runner 上完整运行 `ci.yml`（含全部 8 组安装测试与 7 组真实 `platform-systemd` 验收）通过后方可合入主线发布 `v0.202.0`。
- **未运行**：
  - 真实以太坊主网冷钱包部署、CoW OrderBook / ParaSwap / Pendle 主网实盘交易与 Binance `STRCUSDT` 实盘闭环。
