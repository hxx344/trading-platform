# Apyx 全栈与私有合约仓独立 R3 安全审计整改记录

- **日期**：2026-12-08
- **变更范围与双仓基线**：
  - **公开仓 `trading-platform`（变基对齐主线基线 `v0.209.1` / `532d2c52`）**：修改 56 个受追踪文件，新增 1 个文件（`docs/reviews/2026-12-08-apyx-full-audit-remediation.md`）：
    - 后端与服务（27 项）：`src/apyx/{abi,alerts,backfill,cow-finality,exec-engine,exec-store,feed,flash-loop-engine,flash-loop-math,flash-loop-router,flash-loop-store,flash-loop-types,flash-loop-wallet,flash-loop-watcher,hedger,http,l205-coordinator,mev-share,morpho,rpc,store,strc,wallet}.ts`、`src/eth/http-pool.ts`、`src/service/{apyx,aster-wick,main}.ts`
    - 前端与冷钱包（12 项）：`web/src/{ApyxFlashLoopTab,ApyxLoopVaultPanel,ApyxTradeTab,ApyxVaultOwnerPanel,ApyxWalletTab}.tsx`、`web/src/{apyx-exec-form,apyx-flash-loop-binding,apyx-flash-loop-form,apyx-flash-loop-intent,apyx-vault-binding,apyx-vault-intent,eth-browser-wallet}.ts`
    - 脚本（2 项）：`scripts/{apyx-rollback-config,dev-apyx}.ts`
    - 测试（12 项）：`test/{apyx,apyx-abi,apyx-alerts,apyx-backfill-budget,apyx-exec,apyx-flash-loop-engine,apyx-flash-loop-infra,apyx-flash-loop-page,apyx-l205-hedger,apyx-page,apyx-wallet-finality,aster-wick-setup}.test.ts`
    - 文档与经验（4 项）：`docs/apyx.md`、`docs/reviews/2026-12-08-apyx-full-audit-remediation.md`（本文件）、`LESSONS.md`、`AGENTS.md`
  - **私有合约仓 `D:\vault-contracts`（基线 `033ee96`）**：全量审计 `CowSignerVault`（8,795 B）、`MorphoLoopVault`（20,045 B）、`PoolSwapAdapter`（3,735 B）源码、编译产物、17/17 `@ethereumjs/vm` 单测及 45 选择器跨仓 ABI 对拍（0 合约 P0、0 不一致、0 字节码改动，已部署 Vault v2 `runtimeCodeHash` 100% 兼容）；仅同步更新 `docs/morpho-loop-integration.md`（+3/-1 行）补充 Morpho 2× 单例余额约束、`withdrawCollateral` 精确量规则与未结利息说明。
- **风险等级**：**R3（高风险）** — 涵盖主网 CoW 与循环贷双执行引擎、链上双轨 RBF 与两阶段终局、共享 Binance `STRCUSDT` 对冲记账、Morpho 闪电贷余额上限、行情/告警/存储故障隔离，以及冷钱包纯本机应急恢复隔离与签名防篡改。
- **审查方式与总体结论**：采用**上下文隔离双轨独立只读 R3 审查**（每轮新开只读审查子代理，不改代码、不提交、不合并，共 3 轮）：
  1. **前端与冷钱包安全轨（3 轮 + 终态清零）**：
     - 第 1 轮（`bd1b270a`）：`BLOCK`（`0 P0 / 3 P1 / 1 P2 / 1 P3`）→ 全部修复并复测；
     - 第 2 轮（`3ff86925`）：`BLOCK`（`0 P0 / 1 P1 / 3 P2 / 1 P3`）→ 全部修复并复测；
     - 第 3 轮（`bb3d9c51`）：**`PASS`（`0 P0 / 0 P1 / 1 P2 / 1 P3`）** → 顺手清零剩余 1 P2 + 1 P3 并复跑全部单测、生产构建与双视口 Playwright 验收，终态 **`0 P0 / 0 P1 / 0 P2 / 0 P3`**。
  2. **后端、基建与脚本轨（3 轮 + 终态清零）**：
     - 第 1 轮（`c67af364`）：`FAIL`（`1 P0 / 5 P1 / 2 P2 / 0 P3`）→ 全部修复并复测；
     - 第 2 轮（`afcb98c6`）：`FAIL`（`0 P0 / 2 P1 / 2 P2 / 0 P3`）→ 全部修复并复测；
     - 第 3 轮（`f358e91f`）：**`PASS`（`0 P0 / 0 P1 / 2 P2 / 1 P3`）** → 顺手清零剩余 2 P2 + 1 P3 并复跑全套验证，终态 **`0 P0 / 0 P1 / 0 P2 / 0 P3`**。
  - **总体结论**：双轨独立 R3 审查均已 **PASS** 并清零全部尾项（终态 `P0=0, P1=0, P2=0, P3=0`），变基对齐 `v0.209.1` 后经合并点专项只读复审（`41f78421`）**PASS（0 新发现）**，满足 [code-review.md](../code-review.md) 合并门槛。
- **回滚版本与兼容性**：回滚基线为 **`v0.209.1`**（`532d2c52`，`sudo bash install.sh --version v0.209.1`）。两套执行 SQLite 均**不升 schema 版本**（`APYX_EXEC_SCHEMA_VERSION = 2`、`FLASH_LOOP_SCHEMA_VERSION = 1`）；从 `v0.209.2` 回退至 `v0.205.0` 仍完全兼容 `scripts/apyx-rollback-config.ts` 无损清理流程（详见 [apyx.md](../apyx.md) 第 11.1 节与第 12.1 节）。

## 一、全栈跨仓审计发现闭合总览（5 P0 / 22 P1 / 27 P2）

| 轨道 | 涉及范围 | 闭合问题 | 核心整改内容 |
| --- | --- | --- | --- |
| **Track A（CoW / 钱包 / 对冲 / 终局 / L205）** | `src/apyx/{exec-engine,exec-store,wallet,hedger,cow-finality,l205-coordinator}.ts` | `P0-1 ~ P0-3`、`P1-1 ~ P1-9`、`P2-1 ~ P2-6` | 紧急撤单剔除过期滚仓尾单且禁空单广播、双轨 RBF 按 nonce 分组放行并拦截死 nonce、两阶段 `reconcilePendingVaultTxs` 跨拍暂缓己方 pending 伴生交易、provisional 重组单事务归档冲销与崩溃恢复、`saveHedgeAndAccruePosition` 半 ULP（`dec >= 4`）防整数价容差放宽、`computeOrderWindowSec` 锚定 `estBlockSec`、`resetSupplyBaseline(overrideSupply?)`、`resetFailoverHeadState`、`coordinator.hasPendingActivation()` |
| **Track B（循环贷 / 数学 / 路由 / 监听 / MEV-Share）** | `src/apyx/{flash-loop-engine,flash-loop-store,flash-loop-wallet,flash-loop-math,flash-loop-types,flash-loop-router,flash-loop-watcher,mev-share}.ts` | `P0-4 ~ P0-5`、`P1-C1`、`P1-10 ~ P1-13`、`P2-C1`、`P2-1 ~ P2-7` | 计入 Morpho 单例 `flashLoan + borrow` 2× `loanToken` 余额上限（`apyusd-apxusd`）与未结利息/精确撤押量、`runReconcileTipConfirmedFinality` 良性重组换块直达 finalized 补重算、`syncBenignReorgReceipt` 增量修正闭仓 PnL 与 `(mode, wallet, operator)` 维度高 nonce（`tip_confirmed` + `finalized`）冲突保护、`handleReorgedTx` 区分 `isSelfCancel` 与未失败己方 `emergency_pause` RBF、`planFlashLoopOperatorTx`/`planFlashLoopSelfCancelTx` 后置 RBF 最低费率校验、`uint256` HTTP 入参边界、`ApyxFlashLoopEngine.resetSupplyBaseline(overrideSupply?)` |
| **Track C（行情 / 告警 / 存储 / HTTP / 服务 / 脚本）** | `src/apyx/{feed,alerts,store,backfill,morpho,abi,rpc,strc,http}.ts`、`src/eth/http-pool.ts`、`src/service/{apyx,aster-wick,main}.ts`、`scripts/{apyx-rollback-config,dev-apyx}.ts` | `P1-14 ~ P1-17`、`P2-1 ~ P2-8` 及 3 项 P3 | 基线重置端点双引擎联动返回 `flashLoop`、Card 2.0 合批 `onSettled` 投递失败重试与防重复入卡、共享 `src/eth/http-pool.ts` 并发关闭等待、回填预算/SQLite 瞬态恢复与 `scripts/apyx-rollback-config.ts` `writeJsonAtomic0600` 异常关闭 fd 并清理临时文件 |
| **Track D（前端与冷钱包）** | `web/src/{Apyx*,apyx-*,eth-browser-wallet}.*` | `P1-18 ~ P1-21`、`P2-1 ~ P2-5` 及 4 项 P3 | `forceOfflineConsole` 上提跨重挂载保持、离线/冲突态彻底净化不可信后端地址与 `lastBlockNumber`/`latestQuote`/`morpho`/`deadlineBlock`、常驻应急恢复切换与 `TimeoutError`/`4xx`/`*IntentMismatchError` 降级、独立节点 `acceptOwnership` 与 `indepPendingOwner` 全边界 L089 失效同步、`noteConfirmedBlock` 清加载态并作废陈旧快照、`verifyRouterAmountAndMinOut` 严拒 `minOut <= 0n` |
| **私有合约仓（`D:\vault-contracts`）** | `docs/morpho-loop-integration.md`（合约字节码零改动） | `P1-C1`、`P2-C1` 文档对齐 | 核实三份合约 0 P0、17/17 VM 测试与 45 选择器 ABI 零差异；同步文档记录 2× 单例余额约束、`withdrawCollateral` 精确量规则与未结利息语义 |

> 注：初审曾怀疑 `operatorRepay` 传 `repayAssets = ps.debt` 存在份额下溢风险，经交叉核对 `D:\vault-contracts\contracts\MorphoLoopVault.sol:1143-1144` 证实 `_repayDirect` 在 `repayAssets >= curDebtVirtual` 时自动切换 `callShares = curBorrowShares`，已作为误报排除。

## 二、三轮上下文隔离双轨独立 R3 审查闭环清单

### 2.1 后端、基建与脚本轨（3 轮，终态 `0/0/0/0`）

| 轮次 | 级别 | 位置 | 问题摘要 | 处置与复核状态 |
| --- | --- | --- | --- | --- |
| 第 1 轮 | **P0** | `src/apyx/exec-engine.ts`、`wallet.ts`、`exec-store.ts` | 单笔校验导致伴生 RBF 阻塞应急放行；未按 nonce 组阻断死 nonce RBF；伴生替换误触发 `apyx-fault` 并丢 `cancelRequestedAt` | **二/三轮闭环**：按 nonce 分组放行、拦截死 nonce（含 `overrideNonce < chainNonce` 409）并两阶段收敛保留覆盖单取消意图 |
| 第 1 轮 | **P1** | `src/apyx/exec-store.ts:2141-2154` | 去尾零整数价致 `fracLen = 0`，将 ULP 容差放宽至 `$1.00` | **二轮关闭**：`dec = Math.min(18, Math.max(4, ...))` + 半 ULP 容差 |
| 第 1 轮 | **P1** | `src/apyx/exec-store.ts`、`exec-engine.ts` | Provisional reorg 归档与冲销跨事务，崩溃可留半状态 | **二轮关闭**：单事务 `archiveFinalizedProvisionalNegation` + `listProvisionalReorgRecoveryOrders` 崩溃恢复 |
| 第 1 轮 | **P1** | `src/apyx/flash-loop-engine.ts` | `handleReorgedTx` 未区分 `isSelfCancel` 污染仓位，己方同 nonce RBF 替换误触 `security` 停机 | **二轮关闭**：`isSelfCancel` 早退不污染仓位、己方同 nonce 替换豁免 `security` |
| 第 1 轮 | **P1** | `src/apyx/flash-loop-engine.ts` | `syncBenignReorgReceipt` 覆写闭仓 `-equityUsdc + hedgePnl - hedgeFeeUsdc`，且旧快照可覆写高 nonce `tip_confirmed` 状态 | **二/三轮闭环**：增量 `deltaNet` 修正 + `findHigherNonceTipConflicts` 防旧覆新 |
| 第 1 轮 | **P1** | `src/apyx/flash-loop-wallet.ts` | `planFlashLoopOperatorTx`/`planFlashLoopSelfCancelTx` 上限裁剪后未复验 RBF 最低费率 | **二轮关闭**：裁剪后强校 `minMaxFeePerGasWei`/`minPriorityFeeWei`，不达标抛 `409 gas_too_high` |
| 第 1 轮 | P2 × 2 | `src/apyx/exec-engine.ts`、`scripts/apyx-rollback-config.ts` | `computeOrderWindowSec` 可把 `validFrom` 推至 `estBlockSec` 之后；`writeJsonAtomic0600` 异常可能残留临时文件 | **二轮关闭**：锚定 `estBlockSec` 并拒无效窗口；统一 `try/catch` 关 fd 并删 `tmpPath` |
| 第 2 轮 | **P1** | `src/apyx/flash-loop-engine.ts:7770-7791, 7905-7911` | `tip_confirmed` 良性重组换块后直达 `finalized` 跳过 `syncBenignReorgReceipt`；`findHigherNonceTipConflicts` 漏查已 `finalized` 高 nonce 交易 | **三轮关闭**：晋升前检 `blockChanged` 先拉规范回执重算（失败留 `tip_confirmed` 不删快照）；新增 `listConfirmedTxsAfterNonce` 兼查 `tip_confirmed` 与 `finalized` |
| 第 2 轮 | **P1** | `src/apyx/exec-engine.ts:4374-4433` | `reconcilePendingVaultTxs` 第二阶段命中仍在 `pending` 的己方伴生 RBF 时提前标 `replaced` 清 `cancelRequestedAt` | **三轮关闭**：命中同 `(vault, operator, nonce)` pending 伴生交易时跨拍暂缓结清 |
| 第 2 轮 | P2 × 2 | `src/apyx/flash-loop-engine.ts`、`exec-engine.ts` | `emergency_pause` 己方同 nonce RBF 未豁免 `security` 且未优先取结构化 `replacementTxHash`；多 nonce 待终局场景阻塞对最高卡顿 nonce 发起 RBF | **三轮关闭**：补齐 `emergency_pause` 豁免与结构化哈希优先；多 nonce 且低 nonce 全通过 bypass 时放开最高卡顿 nonce RBF |
| 第 3 轮 | P2 × 2 + P3 × 1 | `flash-loop-store.ts`、`flash-loop-engine.ts`、`exec-engine.ts` | `listConfirmedTxsAfterNonce` 未按 `operator_address` 隔离（轮换 Operator 误报）；`emergency_pause` 豁免未排除已 `reverted` 伴生交易；最高 nonce 未证回执错误未纳入 `hasCandidateReceipt` | **终态清零**：按 `operator_address` 过滤、豁免排除 `reverted`/`rejected`/`dropped`、新增 `hasCandidateReceipt` 并补回归单测 |

### 2.2 前端与冷钱包安全轨（3 轮，终态 `0/0/0/0`）

| 轮次 | 级别 | 位置 | 问题摘要 | 处置与复核状态 |
| --- | --- | --- | --- | --- |
| 第 1 轮 | **P1** | `web/src/ApyxFlashLoopTab.tsx`、`ApyxLoopVaultPanel.tsx` | `ApyxLoopVaultPanel` 重挂载（`key={JSON.stringify(binding)}`）丢失 `forceOfflineConsole` | **二轮关闭**：状态上提至 `ApyxFlashLoopTab` 并与 `rememberBinding(..., { offlineEmergency })` 联动 |
| 第 1 轮 | **P1** | `apyx-vault-binding.ts`、`apyx-flash-loop-binding.ts`、双 Owner 面板 | 离线/冲突态仍纳入后端 `operatorAddress` 或读取后端 `vaultEthWei`/不可信 `vault`/`onchain` | **二轮关闭**：离线/错误/冲突态全面屏蔽后端地址与状态、pending tx 锚定本机绑定地址 |
| 第 1 轮 | **P1** | `ApyxVaultOwnerPanel.tsx`、`ApyxLoopVaultPanel.tsx` | 缺常驻纯本机应急恢复切换入口；`acceptOwnership` 被后端 `pendingOwner` 阻塞 | **二/三轮闭环**：常驻切换按钮 + 4xx/篡改一键切换；`acceptOwnership` 走独立节点实读并按 L089 失效同步 `indepPendingOwner` |
| 第 1 轮 | P2 + P3 | `apyx-flash-loop-form.ts`、`apyx-flash-loop-intent.ts` | `noteConfirmedBlock` 未清 `loading` 与旧块快照；`verifyRouterAmountAndMinOut` 边界与 `routerAmountInRaw` 非空校验 | **二轮关闭**：重置 `loading: false` 并失效旧块快照；严拒 `minOut <= 0n` 与空 `routerAmountInRaw` |
| 第 2 轮 | **P1** | `ApyxVaultOwnerPanel.tsx`、`ApyxLoopVaultPanel.tsx` | 新增 `indepPendingOwner` 写后未失效且覆盖新 `independentSnap`，导致常规所有权变更后误报冲突 | **三轮关闭**：全写/回执/切钱包/清核验/切离线边界清空、`indepCtrl.subscribe` 与 `refreshIndependentAfterTx` 同步、`fetchCalldata` 后置写入并加 epoch 门禁 |
| 第 2 轮 | P2 × 3 + P3 × 1 | `apyx-*-binding.ts`、双 Owner 面板 | 仅恢复绑定在线 `acceptOwnership` 仍纳入后端 `operatorAddress`；`normalizeOfflineFlashState` 未清 `lastBlockNumber`/`latestQuote`/`morpho`；恢复降级漏 `TimeoutError`；确认后 `acceptOwnership` 漏 `requireCurrentHead` | **三轮关闭**：独立 `onchainOperator` 优先屏蔽后端地址、冲突检测补 `ownerSeparationOk` 与 `pendingOwner` 重合、离线态全字段清空、`TimeoutError` 纳入恢复降级、对称补齐 `requireCurrentHead: true` |
| 第 3 轮 | P2 + P3 | `web/src/ApyxLoopVaultPanel.tsx:902-911, 1508-1512` | 在线态切入离线态未清空已被后端写入的 `escapeDeadlineBlock`/`advDraft.deadlineBlock`；`fetchCalldata` 预览 `acceptOwnership` 未传 `requireCurrentHead: true` | **终态清零**：切入离线态立即重置 `deadlineBlock` 为独立快照或空串；预览 `acceptOwnership` 对称传入 `requireCurrentHead: true` 并补单测 |

### 2.3 逃逸缺陷经验沉淀（`LESSONS.md` & `AGENTS.md`）

- 新增 **`L221`**：Morpho Blue 同一交易内叠加 `flashLoan` 与 `borrow` 须计入 2 倍单例 `loanToken` 余额约束，且带路由减仓的 `withdrawCollateral` 须与路由输入精确一致；
- 新增 **`L222`**：链上双轨 RBF 的应急放行、死 nonce 阻断与重组收敛须按 `(operator, nonce)` 分组、跨拍暂缓己方在途伴生交易，并在良性重组换块直达 `finalized` 时先拉规范回执重算账本。

## 三、验证证据（终态冻结树实跑）

### 3.1 已运行（本机 Windows）

- **全仓类型检查**：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）— **PASS（exit 0）**。
- **前端生产构建**：`pnpm build:web`（`vite build --config web/vite.config.ts`，2,268 模块）— **PASS（exit 0，`1.28s`）**。
- **Apyx 与关联单测全套（16 份测试文件 + 3 份飞书卡片/告警单测，含全部新增回归用例）**：
  - `node --test --test-reporter=dot test/any-signal.test.ts test/apyx-abi.test.ts test/apyx-alerts.test.ts test/apyx-auto-resume.test.ts test/apyx-backfill-budget.test.ts test/apyx-cow-eip712.test.ts test/apyx-exec.test.ts test/apyx-flash-loop-codec.test.ts test/apyx-flash-loop-engine.test.ts test/apyx-flash-loop-infra.test.ts test/apyx-flash-loop-page.test.ts test/apyx-l205-hedger.test.ts test/apyx-page.test.ts test/apyx-wallet-finality.test.ts test/apyx.test.ts test/aster-wick-setup.test.ts` 与 `test/feishu-{alerts,card,deposit}.test.ts` — **PASS（349/349 + 飞书 3 组全部通过，0 失败，exit 0）**。
- **前端浏览器测试与双视口 Playwright 实机验收**：
  - `pnpm test:web-browser` — **PASS（32/32 通过，0 失败，0 跳过）**；
  - Playwright 实测 `scripts/dev-apyx.ts`（`configured` 与 `--unconfigured` 双态、`1280×800` 与 `390×844` 双视口）— **PASS（20/20 检查通过，0 `pageerror`、0 CSP 违例、`maxOverflow = 0`、`POST /api/apyx/exec/reset-supply-baseline` 返回 `200 OK` 含 `hasBaseline: true` 与 `hasFlashLoop: true`）**。
- **脚本与差异卫生**：
  - `node scripts/apyx-rollback-config.ts --help` — **PASS（exit 0）**；
  - `git diff --check` + 增量扫描（`.only`/`.skip`/`console.log`/`AbortSignal.any`/内联 `style={{}}`/`dangerouslySetInnerHTML`）— **PASS（CLEAN）**。
- **私有合约仓核验（`D:\vault-contracts`）**：
  - `pnpm check` — **PASS**；`pnpm test` — **17/17 VM 测试 PASS**；`git diff --stat` 确认仅改动 `docs/morpho-loop-integration.md`（+3/-1 行），无合约字节码变化。

### 3.2 未运行与 Linux CI 门禁

- **未在真实外部生产环境实测**：未在真实以太坊主网资金、真实 CoW/ParaSwap/Pendle/Curve Router NG/Builder/MEV-Share 节点、真实 Binance 实盘账户或真实飞书 Webhook 上执行实盘交易与广播。
- **本机 Windows 平台限制**：Windows 非管理员环境下跳过的 POSIX 权限/符号链接测试（如 `test/web.test.ts` 的 symlink `EPERM`）及 Linux `deploy/test-install.sh` / `platform-systemd` 不算本地通过，全部以推送后的 GitHub Actions Ubuntu `ci.yml` 与 `release.yml` 结果为正式发布门禁。
