# Apyx v0.206.0 独立 R3 审查整改记录

- **日期**：2026-12-08
- **变更范围与双仓基线**：
  - **公开仓 `trading-platform`（基线 `v0.206.0` / `2ccfe38c`）**：修改 43 个受追踪文件，新增 3 个文件（`scripts/apyx-rollback-config.ts`、`test/apyx-l205-hedger.test.ts`、`docs/reviews/2026-12-08-apyx-v0206-r3-remediation.md`）：
    - 后端与服务（24 项）：`src/apyx/{alerts,exec-engine,exec-store,exec-types,feed,flash-loop-builder,flash-loop-engine,flash-loop-math,flash-loop-router,flash-loop-store,flash-loop-types,flash-loop-wallet,flash-loop-watcher,hedger,http,l205-coordinator,mev-share,model,rpc,settle-archived-hedge,store,wallet}.ts`、`src/service/{apyx,main}.ts`
    - 前端（4 项）：`web/src/{ApyxLoopVaultPanel,ApyxTradeTab}.tsx`、`web/src/{apyx-flash-loop-form,apyx-flash-loop-intent}.ts`
    - 脚本与部署打包（4 项）：`scripts/apyx-rollback-config.ts`（新增）、`scripts/dev-apyx.ts`、`deploy/package.sh`、`deploy/test-install.sh`
    - 测试（10 项）：`test/apyx-l205-hedger.test.ts`（新增）、`test/{apyx,apyx-alerts,apyx-auto-resume,apyx-exec,apyx-flash-loop-engine,apyx-flash-loop-infra,apyx-flash-loop-page,apyx-page,apyx-wallet-finality}.test.ts`
    - 文档与经验（4 项）：`docs/apyx.md`、`docs/reviews/2026-12-08-apyx-v0206-r3-remediation.md`（本文件）、`LESSONS.md`、`AGENTS.md`
  - **私有合约仓 `D:\vault-contracts`（提交 `033ee96`）**：只读对照 `contracts/MorphoLoopVault.sol`（551–675、946–1177 行），本次无链上合约修改。
- **风险等级**：**R3（高风险）** — 覆盖主网双引擎资金执行与降杠杆 LTV 不变量、共享 Binance `STRCUSDT` L205 协同平空上限、多 RPC 故障转移广播终局收敛、冷钱包 `ownerDeLoop` 独立预言机防盲签与 L054/L089 快照失效、跨版本配置回滚脚本与发布包打包。
- **审查方式与总体结论**：采用**上下文隔离双路独立只读 R3 审查**（每轮新开只读审查者，不改代码、不提交、不合并）：
  1. **前端与冷钱包安全路（`web/` + 页面单测，2 轮）**：第 1 轮（`r3-review-frontend`）检出 `0 P0 / 2 P1 / 2 P2 / 3 P3` → 全部修复 → 第 2 轮（`r3-recheck-frontend`）**PASS（`0 P0 / 0 P1 / 1 P2 / 1 P3`）** → 顺手清零最后 1 P2 + 1 P3 并复跑全部前端单测、生产构建与 1280/390 Playwright 验收，终态 **`0 P0 / 0 P1 / 0 P2 / 0 P3`**。
  2. **后端、基建、部署与文档路（`src/` + `scripts/` + `deploy/` + `docs/` + 后端单测，3 轮）**：第 1 轮（`r3-review-backend`）检出 `2 P0 / 2 P1 / 2 P2 / 0 P3` → 全部修复 → 第 2 轮（`r3-recheck-backend`）确认 5/6 项关闭并在 R1 P0 #1 整改代码上检出 `1 P0 / 1 P1 / 1 P2 / 1 P3` → 全部修复并同步更新文档 → 第 3 轮（`r3-recheck-backend-3`）**PASS（`0 P0 / 0 P1 / 0 P2 / 0 P3`）**。
  - **总体结论**：双路独立 R3 审查终态均为 **PASS（`P0=0, P1=0, P2=0, P3=0`）**，满足 [code-review.md](../code-review.md) 合并门槛。
- **回滚版本与步骤**：**`v0.205.0`**（`c0980e5b`，`sudo bash install.sh --version v0.205.0`）。两套执行 SQLite 均不升 schema 版本；回退前须先在页面停盘并核清全部在途 CoW/循环贷交易与 Binance `STRCUSDT` 空单，停止 `trading-platform` 服务后运行离线幂等清理脚本 `scripts/apyx-rollback-config.ts`（已随发布包打入 `<app-dir>/current/scripts/apyx-rollback-config.ts`）：先 `--dry-run` 临时副本只读预览，再执行正式清理（自动以 `0600` 权限冷备并剥离 `fl_config` 10 项与 `apyx_alert_config` 6 项 `v0.206.0` 新增键、归一化 `routerPreference`/`builderEndpoints` 并执行 `WAL TRUNCATE`），若已绑定 v2 11 字段金库另须备份归档钱包文件。详见 [apyx.md](../apyx.md) 第 11.1 节。

## 一、原 `v0.206.0` 审查发现闭合清单与明确登记项

### 1.1 原审 P0 / P1 / P2 整改闭合（公开仓全量关闭）

| 类别 | 编号 | 核心问题 | 整改落地与核验状态 |
| --- | --- | --- | --- |
| **P0** | P0 #1 | 共享 Binance 账户遭遇 ADL 时，Flash-Loop 按 `min(ownShort, remoteShort)` 限额平空会吞食兄弟 CoW 引擎空单 | **已关闭**：`src/apyx/l205-coordinator.ts` 统一导出 `computeSafeCloseShortCap` / `computeCloseShortCap`（`min(selfClaimedNetShort, max(0, remoteShort - otherOwnNetShort))`），接入 CoW `hedger.ts` 与 Flash-Loop `flash-loop-engine.ts`（含每次切片与 `LIMIT_GTX` 等待后复验），可平量 `< minQty` 转 `attention`；回填 `LESSONS.md` `L205` |
| **P0** | P0 #2 | 休市等比例撤押还债致 LTV 恒等且违背合约 `strictlyReducedDebtAndLtv`；休市未收紧开仓 LTV 上限；RPC 断连 >2h 误判休市 | **已关闭**：`src/apyx/flash-loop-math.ts` 新增 `planDeLeverageToTargetLtv`、`computeSafeRepaySharesFromMinOut`、`verifyDeLoopPostLtvInvariant` 与 `computeEmergencyStrictRepayShares`（优先零滑点 `operatorRepay`，按 `repayRatio > withdrawRatio` 单步降 LTV 并校验份额与向上取整资产双重不等式）；休市同步收紧开仓上限（`off_hours_ltv_exceeded`）；`src/apyx/feed.ts` 严格区分 `stale_feed` 与 `off_hours`；沉淀 `LESSONS.md` `L219` |
| **P1** | P1 #1 | 多节点故障转移广播在节点 A 超时 + 节点 B 明确拒收时覆盖为 `rejected`，丢失在途交易 | **已关闭**：`src/apyx/wallet.ts`、`flash-loop-wallet.ts`、`flash-loop-builder.ts` 记录逐节点处置并通过 `broadcastRawTransaction` / `FailoverBroadcastError` 暴露，仅全部节点确定性拒收且零 `unknown` 时才判 `rejected`，任一 `unknown` 均保留 `(txHash, nonce)` 持续链上收敛；沉淀 `LESSONS.md` `L220` |
| **P1** | P1 #2 | CoW Vault 单在途交易未达 `finalized` 时阻塞紧急撤单与 `vaultEmergencyPause`，受阻时静默返回 | **已关闭**：`src/apyx/exec-engine.ts`、`exec-store.ts` 新增 `inspectPendingVaultTxsForEmergencyBypass`（全部在途 tx 已有规范链尖回执且链上 `latest` nonce 严格前进时放行紧急撤单与急停）与 `reportEmergencyVaultTxBlocked`（受阻必写日志并发 `'apyx-fault'` 告警） |
| **P1** | P1 #3 | 到期 CoW 查单首次失败即升级人工；已预对冲单缺详情无法晋升；`positionFillState` 使 `forceCloseShortOnly` 永久 409 | **已关闭**：引入 `MAX_EXPIRED_COW_LOOKUP_RETRIES = 3` 有界重试；预对冲单凭持久化 `(provisionalSellRaw, provisionalBuyRaw)` + `finalized` 证据完成晋升；`exec-store.ts` 将 `positionFillState` 限定在跟踪态并由 `saveCowAccounting`/`confirmCowArchive` 清理 `provisional_state` |
| **P1** | P1 #4 | Flash-Loop 实盘 `ops` 熔断重启后丢失实盘模式导致健康因子 Keeper 无法减险 | **已关闭**：`fl_meta` 持久化 `halt_mode`，重启后实盘 `ops` 熔断恢复 `status='halted'` + `mode='live'` 保持 Keeper 资格；`observe`/`security` 熔断与人工 `stopped` 仍严格阻断 |
| **P1** | P1 #5 | 回退至 `v0.205.0` 缺少配置前向兼容读取与离线配置清理工具 | **已关闭**：`parsePersistedFlashLoopConfig`、`parsePersistedApyxAlertConfig` 读库忽略未知键保留飞书开关，HTTP 写入口严拒未知键；新建 L063 幂等工具 `scripts/apyx-rollback-config.ts` 并纳入 `deploy/package.sh` 与 `deploy/test-install.sh` |
| **P1** | P1 #6 | CoW 供应量增发阈值（15%）与 Flash-Loop/Alerts/文档（10%）不一致，长期停机基线过期死锁，缺少峰值/基线人工重置入口 | **已关闭**：全链路统一为 **10%**（`APYX_MAX_SUPPLY_SPIKE_PCT = 10`）；CoW 引入 24h 基线 TTL（`APYX_SUPPLY_BASELINE_TTL_MS`）校验前自动刷新；`feed.ts` 峰值防毛刺 + 双引擎仅采信已确认峰值（`<= 100`）；新增登录+CSRF 接口 `POST /api/apyx/exec/reset-supply-baseline` 与 `POST /api/apyx/reset-vault-rate-peak`（透传 `feedRes.peak`）及 `ApyxTradeTab` 折叠二次确认区 |
| **P1** | P1 #7 | 冷钱包 `ownerDeLoop` 缺独立预言机底线、中间池白名单与不实「分账/费率=0」宣称 | **已关闭**：`evaluateOwnerDeLoopOracleFloor` 强制 90% 独立预言机底线（`OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS = 9_000`，`oraclePrice <= 0n` fail-closed）；新增 `OWNER_DELOOP_KNOWN_POOLS` 池白名单；彻底移除笼统「分账/费率=0」，诚实拆分「已证：」与「未证：」 |
| **P1** | P1 #8 | Flash-Loop `onMevShareHint` 命中 `gate.halt` 未停机；CR 骤降检查前覆写内存基线且重启丢失 | **已关闭**：`onMevShareHint` 传导 `triggerHalt`；`checkFundamentalAnomalies` 先验 `crDropStepPct` 并在未熔断时持久化 `last_known_capped_cr` 至 `fl_meta` |
| **P2** | 全量公开仓 P2 | 涵盖对冲/归档（外部空单不阻塞减险、Round-5 点差 500/1000 bps 硬顶、缺资金费率/STRC/锚开仓 fail-closed、`settle-archived-hedge.ts` `LIMIT_GTX`）、CoW（预对冲预算去重、锁块重组检查、`attention` 落账卖单、`dismissPosition` 串行与审计 `force`、EOA/observe 新鲜度、测试标签去误导）、Flash-Loop（Net EV 本金硬限、守恒对账在途分离与 L054 块高护栏、`handleReorgedTx` 单事务、`allowOperatorDeLoop=false` 放行 `operatorRepay`、双引擎保证金预检与 3s GTX 撤单、开仓后瞬态只读重试、持久 `FailoverFlashLoopRpc`、`urgentGas` 应急 Gas）、基建与运维（CoW 落后 RPC 检测、自动路径 calldata 核验与 Pendle 3 选择器收敛、WS `newHeads` 45s 假死看门狗、MEV-Share SSE 建连超时+60s 空闲看门狗、Curve 砸盘扫描截断告警、告警入队失败保 `armed` 退避重试、SQLite 瞬态容错自动重连、停机隔离 `runIsolatedShutdownSteps`）、前端（护栏量纲区间校验、L089/L054 独立快照控制器） | **已全部关闭**：经独立 R3 双路审查逐项核实 |
| **文档** | 7 处差异 | `docs/apyx.md` §11 与代码在休市降杠杆、L205 统一上限、10% 供应阈值与重置接口、`allowOperatorDeLoop` vs `_paused` 矛盾、双对冲器保证金预检与点差/GTX、路由诚实核验边界及 `v0.205.0` 回滚脚本上存在不一致 | **已全部对齐回填**：见 [docs/apyx.md](../apyx.md) 第 11.1–11.4 节，所有路径、常量与端点均对照源码核实 |

### 1.2 明确登记的私库/合约项（不改动链上代码）

1. **`MorphoLoopVault.sol` 暂停权限权衡**：经只读核验 `D:\vault-contracts\contracts\MorphoLoopVault.sol:587-601, 1106-1177`，冷钱包设置 `allowOperatorDeLoop = false` 仅阻止 `executeDeLoop`，零风险直还 `operatorRepay` 在 `!_paused` 时仍允许执行；而 `_paused == true` 同时阻断 Operator 的 `operatorRepay` 与 `executeDeLoop` 属合约安全设计取舍（一旦暂停须由冷钱包 `ownerDeLoop` / `unpause` 介入），已在 `docs/apyx.md` §11.2 与 §11.4 统一说明。
2. **私有合约仓测试与编译器范围**：私有合约仓（`033ee96`）单元测试运行于本地 `@ethereumjs/vm` 与 Mock 合约，未接入主网分叉 CI；`solc 0.8.30` 已知缺陷区间经核查未在三份金库/适配器合约中触发，继续沿用既有私有仓编译门禁。

## 二、本次上下文隔离双路独立 R3 审查发现与多轮闭环清单

### 2.1 前端与冷钱包安全路（2 轮 + 终态清零，已放行）

| 轮次 | 级别 | 位置 | 问题摘要 | 处置与复核状态 |
| --- | --- | --- | --- | --- |
| 第 1 轮 | **P1** | `web/src/ApyxLoopVaultPanel.tsx`（`790-797, 1070-1121, 2417-2423, 2559-2572, 2977-2985`） | 「带入全仓」、切换金库/绑定/操作与复选框隐藏时未复位低预言机底线确认（`escapeAckLowOracleFloor` / `advDraft.allowLowOracleFloor`），可静默绕过 90% 独立预言机门禁 | **已关闭**：新增 `resolveOwnerDeLoopLowFloorAck` 统一裁决并在全部规模/动作/绑定/快照变更路径复位且移除 `exportPreview` 旧值回退；二轮复核关闭 |
| 第 1 轮 | **P1** | `web/src/ApyxLoopVaultPanel.tsx`、`web/src/apyx-flash-loop-{form,intent}.ts` | 交易确认后 `minBlockNumber` 水位未在手动刷新/重试中保留，且 `readFlashLoopIndependentSnapshot` 缺省时跳过 `eth_getBlockByNumber`、`vaultHeadIsCurrent` 与单块锁块（违反 L054） | **已关闭**：新增按金库/绑定单调递增的 `minConfirmedBlockRef` + `noteConfirmedBlock` 全链路透传；`readFlashLoopIndependentSnapshot` 恒设 `requireCurrentHead: true` 并将全部读调用锁死在同一 hex `blockTag`；二轮复核关闭 |
| 第 1 轮 | P2 | `web/src/ApyxLoopVaultPanel.tsx:1069-1091` | 纯 Safe 切换只读 RPC 核验失败时仅清空 `readOnlyCheck` 未调用 `indepCtrl.invalidate`，旧 RPC 快照残留 UI | **已关闭**：切换 URL 及核验 `catch` 均立即作废旧快照；二轮复核关闭 |
| 第 1 轮 | P2 | `web/src/apyx-flash-loop-intent.ts:518-570` | Pendle V4 `redeemSyToToken` 未校验 `SY` 非零与 `netSyIn > 0n` 且跳过 `tokenIn` 比对却宣称「起止代币一致」 | **已关闭**：强验 `SY`/`netSyIn` 并将 `SY` 纳入比对，四类路由器统一由 `verifyTokenPair` 仅在双边实证匹配时输出「起止代币一致」；二轮复核关闭 |
| 第 1 轮 | P3 × 3 | `ApyxLoopVaultPanel.tsx`、`apyx-flash-loop-form.ts` | 初始挂载误报失效胶囊；极大 `referencePrice` 转 `BigInt` 潜在 `RangeError`；过期 `refresh` 抛错覆盖新提示条 | **已全部关闭**：`onlyIfActive: true`、有限性守卫与 `superseded` 早退；二轮复核关闭 |
| 第 2 轮 | P2 | `web/src/ApyxLoopVaultPanel.tsx:1868-1875` | 低底线确认复位 `useEffect` 仅监听 `indepState.epoch`，未监听同代次快照落地与刷新在途勾选竞态 | **已关闭（清零）**：扩展 `prevIndepVersionRef` 监听 `{ epoch, snapshot, updatedAt }` 并在 `indepState.loading` 期间禁用低底线复选框 |
| 第 2 轮 | P3 | `web/src/ApyxLoopVaultPanel.tsx:1401` | 离线恢复 `acceptOwnership` 预读 `pendingOwner` 漏传 `minBlockNumber`（虽广播前 `:1451` 仍强校） | **已关闭（清零）**：统一透传 `requiredMinBlock`（L054） |

### 2.2 后端、基建、部署与文档路（3 轮，终态 `0/0/0/0` 放行）

| 轮次 | 级别 | 位置 | 问题摘要 | 处置与复核状态 |
| --- | --- | --- | --- | --- |
| 第 1 轮 | **P0** | `src/apyx/flash-loop-engine.ts:4560-4579, 4684-4734, 5836-5851`、`flash-loop-math.ts` | `executeDeLoopInternal` 盲目按 `selected.minOutRaw` 覆写 `repayShares` 且未校 `strictlyReducedDebtAndLtv`，紧急二分宽滑点或休市大冲击下会推高 LTV 或链上回滚 `TotalLtvExceeded()` | **三轮完全关闭**：第 2 轮补 `verifyDeLoopPostLtvInvariant` 与休市重算后在二轮复审检出下述 R2 P0/P1/P2 → 第 3 轮经 `computeEmergencyStrictRepayShares`、双重不等式与严格错误码/修订号门控全部闭环并通过 `r3-recheck-backend-3` 复核 |
| 第 1 轮 | **P0** | `src/apyx/flash-loop-engine.ts:7270-7385`、`flash-loop-store.ts` | 守恒对账重构移除 `listTipConfirmedTxs` 保护后未核对 `oc.blockNumber >= tx.blockNumber`（L054），落后块 `B-1` 快照会将块 `B` 新开仓误判强平并平清刚开好的 STRC 空单 | **已关闭**：新增 `listConfirmedOpenTxsAfterBlock` 排除 `oc.blockNumber < tx.blockNumber` 的已确认开仓单（含 `tip_confirmed` 与 `finalized`），`refreshWalletOnchainState` 未达 `minBlockNumber` 返 `false`；二轮复核关闭 |
| 第 1 轮 | **P1** | `src/apyx/exec-engine.ts`、`flash-loop-engine.ts`、`http.ts` | CoW/Flash-Loop 仍直接用原始单拍 `apyVaultRate` 抬高峰值，且 `POST /api/apyx/reset-vault-rate-peak` 未透传 `feedRes.peak` 致异常期重置被陈旧/坏点覆写 | **已关闭**：双引擎仅从 `feed.ts` 确认的 `snap.protocol.apyVaultRatePeak`（`<= 100`）推进峰值；`http.ts` 显式透传 `feedRes.peak`（含 `null`），同步补齐 `scripts/dev-apyx.ts` 接线；二轮复核关闭 |
| 第 1 轮 | **P1** | `src/apyx/flash-loop-engine.ts:1576-1585, 1658-1725` | `FlashLoopStrcHedger.runLeg` 仅循环前查一次 `verifyBeforeSend`，在 2s `LIMIT_GTX` 等待与大额多切片间遇 ADL 未复验 `maxCloseableRemoteShort` | **已关闭**：对 `role === 'unwind'` 每次 `attempt > 1` 重读仓位并复调 `verifyBeforeSend` 动态钳制余量，不足 `minQty` 立刻停发转 `attention`；二轮复核关闭 |
| 第 1 轮 | P2 | `src/apyx/flash-loop-engine.ts:1749-1776` | Flash-Loop 减险终轮 `forceWideLimitIoc` 缺少与 CoW 对齐的 `500/1000` bps 点差硬顶 | **已关闭**：导出 `FLASH_LOOP_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS = 500` / `HARD = 1000`，放宽告警、超限拒单并转 `attention`；二轮复核关闭 |
| 第 1 轮 | P2 | `src/apyx/flash-loop-router.ts:377, 726-796`、`docs/apyx.md` | 自动路径 `verifyFlashLoopRouterCalldata` 放行 Pendle `redeemSyToToken`（`0x339a5572`）时跳过 `tokenIn`/`amountIn` 校验，可被虚高报价做路由抢占式 DoS | **已关闭**：移出 `PENDLE_SEL_REDEEM_SY`，自动路径收敛为 3 个白名单选择器并无条件校验非空 `tokenIn`/`amountInRaw`，同步更新 `docs/apyx.md`；二轮复核关闭 |
| 第 2 轮 | **P0** | `src/apyx/flash-loop-engine.ts:6027-6052`、`flash-loop-math.ts` | 紧急二分 `safeFromExpected` 直接吃掉 99.5% 的 `expectedOutRaw + topUpBudgetRaw`，在 >50 bps 真实滑点下链上确定性回滚 `EquityLimitExceeded()` / `InsufficientBalance` | **已关闭**：新增 `computeEmergencyStrictRepayShares`，保留可行性门禁同时精确解 `minStrictSharesRaw` + 适度余量并封顶于无补足净产出，把剩余换币空间与 `topUpBudgetRaw` 留作真实滑点缓冲（仅在单靠 `expectedLoanOutRaw` 无法跨界时才动用最小必要 `topUpBudgetRaw`）；三轮复核关闭 |
| 第 2 轮 | **P1** | `src/apyx/flash-loop-engine.ts:4694-4735` | 休市部分降杠杆失败重算与 `closeAll` 升级未校验 `errorCode === 'deloop_ltv_not_reduced'` 及 L089 `configRevision`，`config_changed`/`block_advanced`/`builder_rejected` 会穿透升级为 100% 全平 | **已关闭**：透出 `onErrorCode` 并传入 `expectedConfigRevision`（入口与签名前双检 L089），两段重算/全平升级均严格要求 `errorCode === 'deloop_ltv_not_reduced'` 且配置修订号、epoch、会话未变；三轮复核关闭 |
| 第 2 轮 | P2 | `src/apyx/flash-loop-math.ts:582-586` | `verifyDeLoopPostLtvInvariant` 仅校验份额不等式，未同步校验合约 `MorphoLoopVault.sol:951, 1084` 向上取整资产不等式，1e6 虚拟份额边界可能通过本地校核却链上回滚 | **已关闭**：同步强制 `afterDebtRaw < beforeDebtRaw && afterDebtRaw * beforeCollateralRaw < beforeDebtRaw * afterCollateralRaw` 并补 1e6 边界单测；三轮复核关闭 |
| 第 2 轮 | P3 | `src/apyx/flash-loop-engine.ts:1051` | `FlashLoopStrcHedger` 构造未对 `finalUnwindMaxSpreadBps` 做 `Number.isFinite && > 0` 校验与硬顶预钳制 | **已关闭**：对齐 `hedger.ts:172-176` 完成参数清洗；三轮复核关闭 |

### 2.3 逃逸缺陷经验回填（`LESSONS.md` & `AGENTS.md`）

- 扩展 **`L205`**：共享账户兄弟引擎遭遇 ADL 时须统一按 `min(selfClaimedNetShort, max(0, remoteShort - otherOwnNetShort))` 封顶平空并在多切片/GTX 等待间复验，同时外部空单/未归属挂单不得阻塞减险平空；
- 新增 **`L219`**：抵押借贷降杠杆须使还债比例严格大于撤押比例（单步真实降 LTV），且休市判定须依赖新鲜行情源，区分 `stale_feed` 与 `off_hours`；
- 新增 **`L220`**：多节点故障转移广播任一节点结果不明时，不得因后续节点确定性拒收而覆盖为 `rejected`，须保留 `(txHash, nonce)` 走链上收敛。

## 三、验证证据

### 3.1 已运行（本机 Windows）

- **全仓类型检查**：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）— **PASS（exit 0，终态冻结树实跑）**。
- **Apyx 与 `any-signal` 全套测试（15 份测试文件，含 `test/apyx-l205-hedger.test.ts` 与 `scripts/apyx-rollback-config.ts` 回归）**：
  - 终态冻结树全套实跑：`node --test --test-reporter=tap test/any-signal.test.ts test/apyx*.test.ts` — **297 pass / 0 fail / 0 skipped / 0 cancelled**（`111.0s`，exit 0）；
  - `r3-recheck-backend-3` 独立复跑 `test/apyx-flash-loop-engine.test.ts` + `test/apyx-flash-loop-codec.test.ts` — **49 pass / 0 fail** 并完成 BigInt 边界对照 `MorphoLoopVault._sharesToAssetsUp` / `_mulLt` 扫描通过。
- **前端生产构建与双视口浏览器验收（`web/` 与 `scripts/dev-apyx.ts` 自 Round-2 QA 验收后无改动）**：
  - `pnpm build:web` — **PASS（exit 0，`2268` 模块，`apyx-flash-loop-intent` 懒加载分块 `40.95 kB`）**；
  - `pnpm test:web-browser`（生产构建，Chrome `158.0.8127.108`）— **30 pass / 0 fail / 0 skipped**（`76.4s`，exit 0）；
  - Playwright 实测 `node scripts/dev-apyx.ts`（仅绑 `127.0.0.1`，模拟 EIP-6963 冷钱包，`1280×800` 与 `390×844` 双视口）— **PASS（exit 0）**：0 `pageerror`、0 CSP 违例、0 横向溢出（`1280/1280`、`390/390`）；验证 `POST /api/apyx/reset-vault-rate-peak` 与 `POST /api/apyx/exec/reset-supply-baseline` 均返回 `200 OK`；验证 `ownerDeLoop` 90% 独立预言机底线拦截与「带入全仓」自动复位确认并重锁导出、ParaSwap/Curve NG「已证/未证」展示及护栏小数单位校验；测试结束已确认无残留本地服务进程。
- **脚本、打包语法与差异卫生**：
  - `bash -n deploy/package.sh` 与 `bash -n deploy/test-install.sh`（Git Bash）— **PASS（exit 0）**；
  - `node scripts/apyx-rollback-config.ts --help` — **PASS（exit 0）**；
  - `git diff --check` — **PASS（exit 0）**；新增行与新文件扫描确认 0 `.only`、0 `console.log`/`console.debug`、0 `debugger`、0 混杂换行。

### 3.2 未运行与 Linux CI 说明

- **未在真实外部生产环境实测**：本批尚未在真实以太坊主网资金、真实 CoW / ParaSwap / Pendle / Curve Router NG / Builder / MEV-Share 节点、真实 Binance 实盘账户或真实飞书 Webhook 上发单与广播。
- **本机 Windows 环境限制**：全仓 389 份测试文件中，70 项非 Apyx 的 Linux POSIX 专用断言（目录 `fsync` / 符号链接 `EPERM`、`0600` POSIX 权限、`process.getuid`、仅 Linux 实盘门禁与 Windows SQLite 备份锁）在 Windows 跳过/不适用（全仓 Apyx 用例 0 失败；2 个并发负载抖动非 Apyx 套件单独复跑 `89/89` PASS）。
- **Linux Ubuntu CI 待推送验证**：本批修改了 `deploy/package.sh`、`deploy/test-install.sh` 与 `src/service/main.ts`，完整分片 `pnpm test`、`shellcheck deploy/*.sh`、8 组 `deploy/test-install.sh` 与 7 组真实 `platform-systemd` 验收将由推送后的 GitHub Actions Ubuntu `ci.yml` 执行并作为发布门禁。
