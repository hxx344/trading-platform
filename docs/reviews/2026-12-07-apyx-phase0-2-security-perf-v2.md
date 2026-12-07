# Apyx Phase 0–2 安全清零、提效降耗与 Vault v2 对齐代码审查记录

- **日期**：2026-12-07
- **回滚版本 / 双仓基线**：
  - **公开仓 `d:\trading-platform`**：回滚版本 **`v0.205.0`**（提交 `c0980e5b`，`sudo bash install.sh --version v0.205.0`；本批合入前已干净变基整合 `v0.203.1` 实时理论 CR 基准价对齐、`v0.204.0` 页面精简及停用 EOA 接入与 `v0.205.0` 主线）。两套执行 SQLite 均**不升 schema 版本**（`APYX_EXEC_SCHEMA_VERSION = 2`、`FLASH_LOOP_SCHEMA_VERSION = 1`），均启用 `PRAGMA synchronous = FULL` 并仅通过幂等 `ensureColumn` 追加可空列，降级前停机核清在途单与持仓并按 [apyx.md](../apyx.md) 第 11.1 节处理新枚举/v2 钱包绑定即可回退。
  - **私有合约仓 `D:\vault-contracts`（`hxx344/vault-contracts`）**：已推送提交 **`033ee96`**（基线 **`e54a6d3`**；链上不可原地升级，旧 v1 金库先停盘清仓撤权提资，再部署 v2 合约与可选 `PoolSwapAdapter` 并导入 `profile.json`）。
- **风险等级**：**R3（高风险）** — 同时涉及私有仓三份链上合约护栏与无状态路由适配器、公开仓冷钱包防盲签与生产 CSP 源站白名单、主网 L213 两阶段终局与外部强平对账、共享 Binance `STRCUSDT` L205 协同与 2 确认快轨预对冲、多市场 18d 精度与零 API 链上本地路由。
- **审查方式**：采用 **四路完全独立上下文隔离 R3 只读审查**（每轮新开只读审查者，不修改代码、不提交、不合并）：
  1. **合约路（`D:\vault-contracts`）**：2 轮 — 初审（`r3-contracts`）发现 1 P0 / 0 P1 / 2 P2 / 1 P3 → 全部修复 → 二轮复核（`r3-contracts-r2`）**PASS（0 P0 / 0 P1 / 0 P2 / 2 非阻断 P3 文档注释小瑕）**。
  2. **前端与生产 CSP 路（`web/src/*` + `src/http-public.ts`）**：3 轮 — 初审（`r3-frontend`）发现 3 P0 / 2 P1 / 5 P2 / 3 P3 → 全部修复 → 二轮复核（`r3-frontend-r2`）确认初审全闭并挖出关联面 1 P1 + 2 P3 → 全部修复 → 三轮增量复核（`r3-frontend-r3`）**PASS（0 P0 / 0 P1）**。
  3. **后端 B 路（循环贷基建/数学/路由/Builder + 引擎/持久化/HTTP/服务接线）**：2 轮 — 初审（`r3-backend-fl`）发现 3 P0 / 7 P1 / 6 P2 / 3 P3 → 与 `#48 P2-6` 全部修复 → 二轮复核（`r3-backend-fl-r2`）**PASS（0 P0 / 0 P1，登记 2 项非阻断 P2）**。
  4. **后端 A 路（行情/IRM/告警 + CoW 引擎/钱包终局性/Binance 对冲器/L205 协同）**：4 轮 — 初审（`r3-backend-cow`）发现 3 P0 / 4 P1 / 6 P2 / 1 P3（其中 `@monitor-data` 0 P0 / 0 P1 / 2 P2）→ 全部修复 → 二轮复核（`r3-backend-cow-r2`）确认初审全闭，发现 1 项修复新引入 P1（`hedger.ts` 非尾片微残余中断）+ 2 P2 → 修复后三轮增量复核（`r3-backend-cow-r3`）确认 `hedger.ts` P1 与回归测试关闭，发现 `#62 P2 #1` 修复新引入 1 项 P1（`exec-engine.ts` `o.provisionalState === null` 过宽跳过未过期 `reorg_reverted` 买单撤单）→ 按 [code-review.md](../code-review.md) 第 3 轮重新对齐原则统一收敛为 `isActiveProvisionalFill` / `canCancelProvisionalState` 单一谓词并收口 `applyRemoteCowOrderState` → 四轮增量复核（`r3-backend-cow-r4`）**PASS（0 P0 / 0 P1 / 0 P2，仅 1 处非阻断 P3 注释错位）**。
  5. **变基整合独立只读复核与双视口浏览器终验（`r3-rebase-check`，基于 `v0.205.0` 变基后提交）**：确认前端/文档/HTTP/Flash-Loop/Feed/Alerts 与 1280×800 & 390×844 无头 Chrome 五页全绿，并在 `src/apyx/exec-engine.ts` 检出 2 项 `v0.203.1` L217 与 P0-5 融合 P1（跨轮泄漏旧 `lastCrStrcPrice` 与盘前单边 `oracleAligned` 写旧收盘价）→ 全部按精确方案修复并补 2 条回归单测与 `exec-types.ts` 精确 K 线优先，重跑 `pnpm check` 与受影响套件全绿关闭。
  - **总体结论**：四路独立 R3 审查 + 变基整合独立复核与最新双视口浏览器终验全部 **PASS（最终 0 P0 / 0 P1，登记 2 项 B 路非阻断 P2 与 3 处非阻断 P3 文档/注释小瑕）**，满足 [code-review.md](../code-review.md) 合并门槛。
- **双仓变更范围**：
  - **公开仓 `d:\trading-platform`（开发审查基线 `v0.203.0` / `8089cbc5`，合入前变基整合至 `v0.205.0` / `c0980e5b` 之上）**：
    - 新增代码（4 项）：`src/apyx/flash-loop-math.ts`、`src/apyx/http-pool.ts`、`src/apyx/l205-coordinator.ts`、`src/apyx/mev-share.ts`
    - 修改后端与服务（30 项）：`src/apyx/{abi,alerts,contracts,cow-client,cow-eip712,exec-engine,exec-store,exec-types,feed,flash-loop-builder,flash-loop-codec,flash-loop-engine,flash-loop-router,flash-loop-store,flash-loop-types,flash-loop-wallet,flash-loop-watcher,hedger,http,model,morpho,rpc,store,vault-codec,wallet}.ts`、`src/http-public.ts`、`src/service/{apyx,feishu-alerts,main}.ts`、`scripts/dev-apyx.ts`
    - 修改前端（15 项）：`web/src/{ApyxAlertsPanel,ApyxFlashLoopTab,ApyxLoopVaultPanel,ApyxPage,ApyxTradeTab,ApyxVaultOwnerPanel,ApyxWalletTab}.tsx`、`web/src/{apyx-alerts-form,apyx-exec-form,apyx-flash-loop-binding,apyx-flash-loop-form,apyx-flash-loop-intent,apyx-vault-binding,apyx-vault-intent,eth-browser-wallet}.ts`
    - 修改测试（13 项）：`test/{apyx-abi,apyx-alerts,apyx-auto-resume,apyx-cow-eip712,apyx-exec,apyx-flash-loop-codec,apyx-flash-loop-engine,apyx-flash-loop-infra,apyx-flash-loop-page,apyx-page,apyx-wallet-finality,apyx,web}.test.ts`
    - 文档与经验（5 项）：`docs/apyx.md`、`docs/frontend.md`、`docs/reviews/2026-12-07-apyx-phase0-2-security-perf-v2.md`（新建）、`LESSONS.md`、`AGENTS.md`
  - **私有合约仓 `D:\vault-contracts`（提交 `033ee96`，相对基线 `e54a6d3`）**：
    - 新增（2 项）：`contracts/PoolSwapAdapter.sol`、`test/pool-swap-adapter.test.ts`
    - 修改（10 项）：`contracts/{CowSignerVault,MorphoLoopVault}.sol`、`contracts/test/VaultMocks.sol`、`scripts/{compile,deploy-tool}.ts`、`test/{cow-signer-vault,morpho-loop-vault}.test.ts`、`package.json`、`README.md`、`docs/morpho-loop-integration.md`（编译产物 `artifacts/*.json` 被 `.gitignore` 忽略，已核实与新鲜编译逐字节一致）

## 一、已核实核心安全与资金边界

1. **私有仓 Vault v2 字节码卫生、紧急滞回带与无状态适配器**：
   - 三份合约经 `solc 0.8.30`（`viaIR + runs=200 + cancun + appendCBOR:false`）实核：**0 immutable、0 CBOR、0 业务特征词/硬编码地址**；runtime 体积 `CowSignerVault = 8,795 B`、`MorphoLoopVault = 20,045 B`、`PoolSwapAdapter = 3,735 B`（均远低于 `24,576 B`）；`PoolSwapAdapter` 反汇编确认 `0 SLOAD / 0 SSTORE`（仅 `TLOAD=6, TSTORE=4`）。
   - `MorphoLoopVault` v2 将 `uint16 emergencyLtvBps` 零槽位开销打入 Slot 1 剩余 2 字节，强制 `emergencyMinSellPrice < minSellPrice` 时 `emergencyLtvBps >= maxLtvBps + 200` 且 `emergencyLtvBps * 1e14 < lltv`，彻底封堵 12 秒计息微超 `maxLtvBps` 触发贱卖的 P0 路径；`operatorRepay`、`remainingEquityBudget` CAS/单调累充、实时仓位截断与条件贿赂（仅用 Operator 自带 `msg.value <= maxBribeWei`，零债带贿直接 `revert ZeroAmount()`）全部经 `@ethereumjs/vm` 验证。
2. **跨仓真实 `@ethereumjs/vm`（Cancun）字节对拍**：
   - 直接加载私有仓真实 `artifacts/*.json` 与公开仓 `vault-codec.ts`、`cow-eip712.ts`、`wallet.ts`、`flash-loop-codec.ts`、`flash-loop-wallet.ts`、`web/src/apyx-{vault,flash-loop}-intent.ts` 实跑 **20 / 20 PASS**：覆盖 `CowSignerVault` v2 608B `validFrom` 证书、6 类畸形 ABI 恒返 `0xffffffff`、`setGuardConfig` 自动递增 epoch、`MorphoLoopVault` v2 23 字 736B `getState()`、11 字段 `setGuardConfig`（`0x1f118080`）/`setMarket`（`0xa67f2a50`）、`PoolSwapAdapter` 两跳与 `msg.value` 贿赂、`operatorRepay`、紧急底价 LTV 滞回带与 `PositionAdjusted` `actionType = 1..5` 全日志解码。
3. **红线 #1 ~ #6 与零泄漏/CSP 硬边界**：
   - **红线 #1 / #2**：绝不提前释放 CoW 买单槽位；2 确认快轨预对冲先单事务落盘 `provisional_hedging`（L212）、全程占位直至 `finalized` + EIP-2935 祖先证明、终局按 UID 去重、深重组先查 `'latest'` 块 `filledAmount` 区分兄弟块重入与真实否定并闭环买卖双边及重启恢复。
   - **红线 #3**：循环贷删除模拟批冗余 `eth_call`，保留 `eth_estimateGas`（`dynamicFee` 贿赂前置锁定 `msg.value` 带入模拟）与同批 `eth_getCode`（L216）。
   - **红线 #4**：健康因子 Keeper 严守 `checkKeeperSigningAllowed`，遇任何安全故障、`stopped`、`observe` 或非 `ops` 熔断严禁签名发单，每次异步 `await` 后签名前复验。
   - **红线 #5 / #6**：条件贿赂严禁动用金库本金或已有 ETH；公开仓零 MetaMorpho 自动停泊、零旧合约名/字节码、`COW_DEFAULT_APP_DATA` 零 `"trading-platform-apyx"` 恒定指纹、全链路零 `AbortSignal.any`（L206）；`src/http-public.ts` 仅在 `APP_HEADERS` 精确白名单 4 个只读主网 RPC 源站（无通配 `https:`），全部执行与钱包路由严守登录鉴权与只读令牌 `403`。

## 二、四路独立 R3 审查发现与关闭清单

### 2.1 合约路（`D:\vault-contracts`，2 轮，已放行）

| 轮次 | 级别 | 位置 | 问题摘要 | 处置与复核状态 |
| --- | --- | --- | --- | --- |
| 第 1 轮 | **P0** | `contracts/MorphoLoopVault.sol:997,1053-1081` | `emergencyMinSellPrice` 复用正常上限 `_maxLtvBps`（0 bps 滞回带），被攻陷 Operator 可满开或抽押至 8000 bps、1 块（12s）计息即激活贱卖（`@ethereumjs/vm` PoC 复现 12 秒盗取 62.5% 权益） | **已关闭**：Slot 1 零槽位新增 `uint16 emergencyLtvBps`（`MIN_EMERGENCY_LTV_GAP_BPS = 200` 且 `< lltv`），`GuardConfig` 升至 11 字段、`getState()` 升至 23 字 736B，补齐路径 A/B 与区间回滚测试；二轮 `storageLayout` 与 VM 实测通过 |
| 第 1 轮 | P2 | `contracts/MorphoLoopVault.sol:583-596,1096-1099` | `operatorRepay` 零债无操作返回 `(0, 0)` 时仍向 `block.coinbase` 支付 `msg.value` 贿赂 | **已关闭**：`bribe > 0 && assetsRepaid == 0` 直接 `revert ZeroAmount()`，无贿仍返 `(0, 0)`；二轮核实 |
| 第 1 轮 | P2 | `test/morpho-loop-vault.test.ts`、`test/pool-swap-adapter.test.ts` | 重入测试未真正命中 `ReentrancyGuardReentrantCall`、缺 `PoolSwapAdapter` 回调重入、缺 `_repayDirect` `MAX_UINT256` 与脏 32B 布尔返回测试 | **已关闭**：全部 3 类回归测试已补齐并精确断言错误选择器；二轮核实 |
| 第 1 轮 | P3 | `contracts/PoolSwapAdapter.sol:79-83,152-204` | 多跳 `idx > 0` 中间代币未退回非标准池未消耗余量 | **已关闭**：记录 `stepInBaseline` 并将跳后未消耗中间代币退回 `msg.sender`；二轮在 `swapSplit` 环路与预置尘埃探针中核实 |
| 第 2 轮 | P3（不阻塞） | `docs/morpho-loop-integration.md:13`、`scripts/deploy-tool.ts:11` | 文档标题仍写「10 字段」（正文已为 11 字段）；脚本顶部用法注释漏列 `--emergency-ltv-bps`（解析与 README 已齐） | **登记（非阻断）**：仅私有仓文档/注释小瑕，不影响合约与 ABI |

### 2.2 前端与生产 CSP 路（`web/src/*` + `src/http-public.ts`，3 轮，已放行）

| 轮次 | 级别 | 位置 | 问题摘要 | 处置与复核状态 |
| --- | --- | --- | --- | --- |
| 第 1 轮 | **P0** | `web/src/apyx-flash-loop-{form,intent}.ts`、`web/src/ApyxLoopVaultPanel.tsx` | `apyUSD/apxUSD`（18d 借出币）在 `ownerDeLoop` 滑点、护栏/还债/预算编码与确认摘要硬编码 6d USDC，致滑点底线缩小 `10^12` 倍 | **已关闭**：由本机 `pin.marketId` 推导权威 `loanToken`/`loanDecimals`/`loanSymbol` 贯通冷钱包与编解码全链路并补 18d 回归测试；二轮核实 |
| 第 1 轮 | **P0** | `web/src/ApyxLoopVaultPanel.tsx`、`web/src/apyx-flash-loop-binding.ts` | 未固定服务端 `oc.adapterAddress` 即开放一键 `setRouter(true)`，且 `ownerDeLoop`/`trackedRouters` 漏传导致真实 Adapter 不可用 | **已关闭**：`FlashLoopVaultBinding` 与 `profile.json` 新增成对 `adapterAddress` + `adapterCodeHash`，独立节点强制 `eth_getCode` 核验并拒信未固定服务端地址；二轮核实 |
| 第 1 轮 | **P0** | `web/src/apyx-flash-loop-intent.ts:103,277-281,352-407` | `inspectOwnerDeLoopRouterData` 放行不透明 ParaSwap BalancerV2 与未验 `pendleSwap`/`extCalldata`/多元素并行 `swaps[]` 的 Pendle V4 却宣称零分账 | **已关闭**：移出 BalancerV2 仅留 4 个显式函数；Pendle 仅放行官方白名单地址、`swapType === 0` + 空 `extRouter`/`extCalldata`、`swapTokensToTokens` 限单笔；二轮核实 |
| 第 1 轮 | **P1** | `src/http-public.ts:15`、`web/src/eth-browser-wallet.ts`、两套 Owner 面板 | 纯 Safe 浏览器直连外部只读 RPC 与生产 CSP `connect-src 'self'` 冲突，真实浏览器 100% 被拦截（单测因注入 `fetchImpl` 漏检） | **已关闭**：`src/http-public.ts` `APP_HEADERS` 精确追加 4 个主网只读 RPC 源站白名单（无通配 `https:`），前端导出同源白名单并改预设 `<select>` 拒收外域，`test/web.test.ts` 补精确 CSP 断言；二轮核实并沉淀为 `LESSONS.md` `L218` |
| 第 1 轮 | **P1** | 两套 Owner 面板 `fetchCalldata`、`apyx-*-intent.ts` | 恢复通道降级 `catch` 匹配死字符串且含 `liveErrorRef.current`，会静默吞掉载荷篡改、4xx 与独立节点核验异常 | **已关闭**：新增显式 `VaultIntentMismatchError` / `FlashLoopIntentMismatchError`，仅对 `api()` 的 `TypeError` / `ApiError(status >= 500)` 降级本地编码；二轮核实 |
| 第 1 轮 | P2 × 5 / P3 × 3 | `apyx-flash-loop-intent.ts`、`ApyxLoopVaultPanel.tsx`、`ApyxVaultOwnerPanel.tsx`、`ApyxWalletTab.tsx`、`apyx-flash-loop-form.ts` | `ownerDeLoop` 块新鲜度与 `deadlineBlock > height`、高级工具直签复用 `independentSnap` + `depositApxUsd`、离线 `acceptOwnership`、`!configured && binding` 纯本机应急台入口、`handleQuickWithdraw` `busyRef` 锁、过时文案/卡 6 预禁用/`validateAdapterSteps` 校验 | **已全部关闭**：二轮逐一核实关闭 |
| 第 2 轮 | **P1** | `web/src/ApyxFlashLoopTab.tsx:955,1071,1074,1202-1245` | 关联同类路径遗漏：父页签 `ApyxFlashLoopTab` 杠杆预演条、顶部 KPI 与三路比价表仍硬编码 6d USDC，18d 市场静默放大 `10^12` 倍 | **已关闭**：新增 `resolveActiveFlashLoopMarket` 与 BigInt `rawLoanToNumber` 全面替换，全文件零 `1e6` / 6d 硬编码残留并补回归单测；三轮核实关闭 |
| 第 2 轮 | P3 × 2 | `web/src/ApyxVaultOwnerPanel.tsx:890`、`web/src/apyx-flash-loop-intent.ts:439` | 离线模式 `acceptOwnership` 悬停提示残留；Pendle `swapTokenToTokenViaSy` `hopDetail` 缺 `SY` 地址 | **已全部关闭**：三轮核实关闭 |

### 2.3 后端 B 路（循环贷基建/数学/路由/Builder + 引擎/持久化/HTTP/服务接线，2 轮，已放行）

| 轮次 | 级别 | 位置 | 问题摘要 | 处置与复核状态 |
| --- | --- | --- | --- | --- |
| 第 1 轮 | **P0-1** | `src/apyx/flash-loop-engine.ts:6135-6257,2986,3684,8347` | `tip_confirmed` 未等 `finalized` 在短重组直接终态标 `reverted` 平空单、绕过 `reconcileQueue` 并发竞态、`handleReorgedTx` 未回滚 `deloop`/`operator_repay` 账本 | **已关闭**：全部纳入 `reconcileQueue` 串行；`finalized` 前绝不终态判 `reorged`，仅过期且内存池查无触发去重 `triggerEarlyReorgProtection`；同事务落盘前置快照并在重组时精确回滚 + `finally` 强刷链上仓位；二轮核实 |
| 第 1 轮 | **P0-2** | `src/apyx/flash-loop-engine.ts:4021-4050,4111,4141-4176` | 多仓场景按整库计算部分降杠杆（`offHoursPreDeLeverage` 与二分缩量 50%/25%/12.5%）却硬绑单仓 `positionId`，丢弃余量记账并触发假阳性 Morpho 外部强平 | **已关闭**：整库部分降杠杆统一传 `positionId: null`，按剩余抵押比例分摊全部活跃仓位与平空，补双仓回归单测；二轮核实 |
| 第 1 轮 | **P0-3** | `src/apyx/flash-loop-engine.ts:4109,4167,4259-4332,5255-5450` | 独立健康因子 Keeper 异步 `await` 后签名前未复验 `stopped`/非 `ops` 熔断，且 `observe` 模式可绕过隔离签实盘单 | **已关闭**：新增 `checkKeeperSigningAllowed` 并解耦 `keeperMode` 与 `manual`，每次异步 `await` 后签名前复验，严格隔离 `observe`；二轮核实 |
| 第 1 轮 | **P1-1 ~ P1-7** | `flash-loop-engine.ts`、`flash-loop-store.ts`、`flash-loop-wallet.ts`、`contracts.ts` | (1) `onHaltNeeded` 忽略 `ops` 硬编 `security` 锁死 Keeper；(2) `APY_TO_VAULT_MIN_RATIO = 0.92` 误封死 `apyusd-apxusd` 8% 默认阈值；(3) MEV-Share Backrun 绕过 `maxDiscountPct` 且未抬高链上 `minColOut`；(4) 外部强平对账漏扫有剩余抵押的 `attention` 仓（防二次级联强平）；(5) 5 块 bundle 过期判定过短且兜底 `public_rpc` 未落盘 `submit_mode`；(6) `ownerCalldata` 漏传 `newBudget`/`newBudgetRaw` 致清零预算恢复通路失效；(7) `buildFlashLoopOwnerCalldata` / `parseFlashLoopGuardConfigInput` 18d 市场硬编码 6d USDC | **已全部关闭**：逐一修复并补回归测试，二轮全部核实关闭 |
| 第 1 轮 | P2 × 6 / P3 × 3（含 `#48 P2-6`） | `http.ts`、`flash-loop-{engine,wallet,codec,builder}.ts`、`service/apyx.ts` | `/deloop` 与 `/quote` `withdrawApy`/`withdrawApyRaw` 对齐；`computeEmergencyPauseState` 链上解锁归位 `'none'`；`planFlashLoopOperatorTx` 动态贿赂前置锁定带入 `eth_estimateGas`；`operatorRepay` 0.2% 计息缓冲；`maxEquityPerTx < equity` 估算前拦截；`runBootRecovery` 关闭对冲时 `hedging` 仓兜底；`encodeCurveRouterNgExchangeCall` 长度断言；`clampedCloseTipWei` 对齐；`private_tx` 严判 `null`/`false` 为 `unknown`；`close()`/`drain()` 调 `closeSharedKeepAlivePool()` | **已全部关闭**：二轮逐项核实关闭 |
| 第 2 轮 | **P2（登记，不阻塞）** | `src/apyx/flash-loop-engine.ts:4915-4919` | `mevShareHint` 投机 Backrun 抬高 `effectiveMinColOut` 后对 `latest` 块执行 `eth_estimateGas` 回滚仍累加 `simConsecutiveReverts`（连遇 3 条 hint 可能误触 `ops` 熔断） | **已登记**：不影响资金安全与本批放行，后续迭代改为仅 `!mevShareHint` 时累加 |
| 第 2 轮 | **P2（登记，不阻塞）** | `src/apyx/flash-loop-engine.ts:6246,6537-6555,6610-6624` | `deloop_applied`/`repay_applied` 存绝对前置快照且 `listTipConfirmedTxs` 按 `nonce ASC` 遍历，同 ~12m 终局窗连续 2 笔同时遭深重组否定时升序回滚后一笔快照会覆写前一笔（但已立即 `security` 熔断且全标 `attention` 交人工核对） | **已登记**：不影响本批放行，后续迭代改为按 `nonce DESC` 倒序回滚或存 delta 增量 |

### 2.4 后端 A 路（行情/IRM/告警 + CoW 引擎/钱包/对冲器/L205，4 轮，已放行）

| 轮次 | 级别 | 位置 | 问题摘要 | 处置与复核状态 |
| --- | --- | --- | --- | --- |
| 第 1 轮 | **P0 × 3** | `src/apyx/hedger.ts:1142-1190`、`src/apyx/exec-engine.ts:4442-4476,3856-3886` | (1) 大额拆单用全局 `attempt` 取模替代单片重试，第 3 片误切 MARKET 或中止留裸多；(2) `handleProvisionalReorgNegation` 遗漏 `sell_apx` 持仓转 `attention` 致重组后留 100% 裸多；(3) `checkRiskAndMaybeHalt` 在新轮 `crRound` 且 `!oracleAligned` 时把暴跌现价写入 `lastCrStrcPrice` 绕过 P0-5 错位保护 | **已关闭**：改为外层切片 + 内层单片循环、`sell_apx` 重组否定同步转 `attention` 并告警停机、错位时清空 `lastCrStrcPrice` 与 `meta:last_cr_strc_price`；二轮核实 |
| 第 1 轮 | **P1 × 4** | `src/apyx/exec-engine.ts`、`src/apyx/exec-store.ts`、`src/apyx/wallet.ts`、`src/apyx/hedger.ts` | (1) 2 确认预对冲买单 Step 2 双重计数误撤邻档与 `isFinalizingRolloverTail` 提前释放槽位；(2) `netCarryDailyBps` 退出调整符号相反；(3) 红线 #2(d) 重启恢复未先验重组、兄弟块重入误平有效空单、重组残留空单 UI `forceCloseShortOnly` 自锁；(4) `LIMIT_GTX` 等待期中止传已 aborted 信号撤单失败且恢复不撤清 | **已关闭**：全部 4 项修复并补回归测试；二轮核实关闭 |
| 第 1 轮 | P2 × 6 / P3 × 1 | `l205-coordinator.ts`、`exec-engine.ts`、`hedger.ts`、`alerts.ts`、`http-pool.ts` | L205 跨子账户全量查历史账本与 `commitActivation` 二次复核；`vaultEmergencyPause` 调 `releaseL205ActiveClaim()`；`bump_epoch` 成功后清冻结标志并标旧 epoch 挂单 `canceling`；`nativePositions` 账户不匹配 fail-closed；`alerts.ts` `apxSupplyBaseline` 滚动落库（`@monitor-data` 仅有的 2 项 P2 之一）；`closeSharedKeepAlivePool()` 接入 `service/apyx.ts`；`unwindAfterSellFill` 见 `adlDetected` 即时转 `attention` | **已全部关闭**：二轮逐项核实关闭（`@monitor-data` 子路至此 0 P0 / 0 P1 / 0 P2） |
| 第 2 轮 | **P1** | `src/apyx/hedger.ts:1163-1171,1221-1224,1479-1481` | P0 #1 改为外层切片后，非尾片部分成交留 `[minQty, minNotional/refPrice)` 微残余会触发 `minNotional` 中断并中止全部剩余切片 | **已关闭**：`advanceSliceProgress` 将不足 `minNotional` 的非尾片微残余自动滚入后续切片并加兜底分支与回归单测；三轮核实关闭 |
| 第 2 轮 | P2 × 2 | `src/apyx/exec-engine.ts:5579,6044`、`test/apyx-exec.test.ts` | 风控全撤/`syncBuyLadder` Step 1 跳过预对冲态避免白烧 Gas；补充兄弟块重入保留对冲回归用例 | 兄弟块回归用例已于三轮核实关闭；第 1 项过滤修复因过宽触发下述三轮 P1 |
| 第 3 轮 | **P1** | `src/apyx/exec-engine.ts:6043-6047`（关联 `5579,6322,4849-4864`） | `#62 P2 #1` 新增 `o.provisionalState === null` 过滤过宽，一并跳过未过期的 `reorg_reverted` 活买单，致深重组后急停全撤无法撤单、剩余 `validTo` 内可被重撮合造成裸多 | **已关闭（四轮放行）**：按第 3 轮重新对齐原则收敛至单一谓词 `isActiveProvisionalFill` 与 `canCancelProvisionalState`（未过期 `reorg_reverted` 必进撤单批次且保留 `provisional_state`，已过期不烧 Gas），同步收口 `applyRemoteCowOrderState` 防止同拍旧快照覆写回 `open` 并补强 `test/apyx-exec.test.ts` 回归断言；四轮核实关闭 |
| 第 4 轮 | P3（不阻塞） | `src/apyx/exec-engine.ts:452` | 原属下方 `isNearExpiryOpenTail`（L464）的 JSDoc 注释在插入 `isActiveProvisionalFill` 时未随之下移 | **登记（非阻断）**：纯注释位置小瑕，零功能影响 |

### 2.5 变基整合复核（`r3-rebase-check`，`v0.203.1` + `v0.204.0` + `v0.205.0` 融合复查）

| 级别 | 位置 | 问题摘要 | 处置与复核状态 |
| --- | --- | --- | --- |
| **P1-1** | `src/apyx/exec-engine.ts:2508-2528` | `computeAnchorForSnapshot` 未按 `cappedCrRoundId === lastSeenCrRoundId` 隔离 `lastCrStrcPrice`，在 `paused`/首拍跨 CR 轮次时可能泄漏旧轮基线绕过 P0-5 fail-closed 或经 `Math.max` 覆盖新轮 K 线 | **已关闭**：引入 `sameCrRound` 仅同轮传 `lastCrStrcPrice`（跨轮传 `null`），`exec-types.ts` `isKlineAlignedRef` 直接采信精确 `strcRefUsd`；补 `test/apyx-exec.test.ts` 与 `test/apyx-cow-eip712.test.ts` 回归用例并全绿通过 |
| **P1-2** | `src/apyx/exec-engine.ts:3904-3923` | `oracleAligned` 单边判断且缺时间戳判真，盘前/夜盘（`strcTs < crTs - 5m`）无 K 线时会把旧收盘 `strcOracleUsd` 写入 `lastCrStrcPrice`，且 `crIsRecent` 回落未限 `strcLive.fresh && source === 'binance_connector'` | **已关闭**：改为双向对齐 `|strcTs - crTs| <= 5m`，`crIsRecent` 回落严格要求 `strcTs <= crTs + 5m` 且 `strcLive.fresh && source === 'binance_connector'`，其余清空基线；补 `test/apyx-exec.test.ts` 盘前与 `observe` 回归用例全绿通过 |

## 三、验证证据

### 3.1 已运行（变基整合至 `v0.205.0` / `c0980e5b` 后全绿回归门禁 + 各路终审实跑，本机 Windows）

- **跨仓真实 Cancun `@ethereumjs/vm` 100% 字节对拍（`cross-repo-vm-verify.ts`）**：**20 / 20 PASS（exit 0）**（直接加载私有仓 `033ee96` 真实 `artifacts/{CowSignerVault,MorphoLoopVault,PoolSwapAdapter}.json` 与变基定稿后的公开仓前后端 codec/wallet/intent，覆盖 608B `validFrom` 证书、6 类畸形 ABI 非 revert `0xffffffff`、`setGuardConfig` 自动递增 `orderEpoch`、`0x1f118080`/`0xa67f2a50`/`0x8cc8624b`、736B 23 字 `getState()`、288B 9 字 `getPositionState()`、CAS 预算、`PoolSwapAdapter` 两跳 + `msg.value` 贿赂、常态与超 `emergencyLtvBps` 紧急平仓、`ownerWithdrawCollateral(MAX)`、`PositionAdjusted` `actionType = 1..5` 及 P0-1 `inspectOwnerDeLoopRouterData`）。
- **全仓类型检查与前端生产构建**：
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：**exit 0（0 errors）**；
  - `pnpm build:web`：**exit 0（built in 2.15s）**，`web/dist/assets/*` 共 144 个资产全量扫描 **0** `ApyxCowVault`/`ApyxFlashLoopVault` 残留，`apyx-vault-intent`（96.64 kB）与 `apyx-flash-loop-intent`（33.23 kB）保持独立懒加载分块。
- **全部 13 个 Apyx 测试套件 + 生产 CSP 白名单断言 + 组件隔离摘要**：
  - 变基整合后全量 13 个 Apyx 测试文件（`243 / 243 PASS`）+ `#85` P1-1/P1-2 修复后增补 2 条回归用例（合计 **245 项**）并重跑 `pnpm check` 与受影响套件 `test/apyx-cow-eip712.test.ts`、`test/apyx-exec.test.ts`、`test/apyx-auto-resume.test.ts` 全绿通过；
  - `node --test --test-name-pattern="CSP" test/web.test.ts`：**2 / 2 PASS, 0 FAIL（exit 0）**（HTTP CSP 防内联与 4 预设只读 RPC `connect-src` 精确白名单全通过；注：完整 `test/web.test.ts` 14/15，唯一失败为 Windows 环境既有的 `symlinkSync` `EPERM`，与本批无关）；
  - `deploy/component-digests.mjs`（独立 scratch staging 目录实跑并已清理，变基前）：**exit 0**（`.control`/`.dex`/`.executor`/`.market-sha256` 四组件隔离无回归）；
  - 后端 A 路四轮独立复核（`r3-backend-cow-r4`）实跑：`node --test test/apyx-exec.test.ts` **84 / 84 passed**（`v0.204.0` + `#85` 回归补齐后扩至 87 项全过）、`pnpm exec tsc -p tsconfig.json --noEmit` **exit 0**；
  - `git diff --check`：exit 0。
- **变基整合后基于最新 `web/dist` 的真实无头 Chrome 双视口终验（`r3-rebase-check` 于 `scripts/dev-apyx.ts --port 4749` 实跑，`1280×800` 与 `390×844`）**：
  - 全覆盖 `#/apyx`、`#/apyx/trade`、`#/apyx/wallet`、`#/apyx/history`、`#/apyx/flash-loop` 五页签 + 拦截未配置 `#/apyx/wallet`（确认无传统 EOA 接入页签）+ 注入 `provisional_hedging`（「`2确认预对冲中`」）+ 展开「更多指标」/6 类告警/Owner 操作台：**0 `pageerror`、0 CSP 违例、0 JS `console.error`、`390×844` 全路由及展开态 `overflowPx = 0`**，`/` 响应头精确含 4 源站 `connect-src`，`web/dist/assets` 144 文件 0 旧合约名残留（`#85` P1 修复仅涉及后端 `exec-engine.ts`/`exec-types.ts`，前端与 `web/dist` 零改动）。
- **私有合约仓 `D:\vault-contracts` 终态核验（已推送提交 `033ee96`）**：
  - `pnpm check`（`tsc --noEmit`）：**exit 0**；
  - `pnpm test`（`cow-signer-vault`、`morpho-loop-vault`、`pool-swap-adapter`）：**17 / 17 passed, 0 failed**（`r3-contracts-r2` 终审实跑，后续源码零变更）；
  - 只读脚本核验（`r3-contracts-r2`）：`artifacts/*.json` 与新鲜 `compile()` 逐字节一致、`storageLayout` Slot 1 精确 32B、`PoolSwapAdapter` 反汇编 0 `SLOAD`/0 `SSTORE`、18 选择器与事件 topic0 对齐、`@ethereumjs/vm` 边缘探针与 `deploy-tool` CLI `--emergency-ltv-bps` 矩阵全过；
  - `git status --short` 仅含 10 修改 + 2 新增正式文件（`contracts/PoolSwapAdapter.sol`、`test/pool-swap-adapter.test.ts`），0 脏临时文件。

### 3.2 Linux CI 说明与未运行

- **Linux CI（待合入后于 Ubuntu runner 执行，不计为本机已通过）**：
  - 本机为 Windows，不运行全量分片 `pnpm test`（含 Windows 受限的 `test/web.test.ts` `symlinkSync` 与 `test/executor-modules.test.ts` 临时目录 `rmSync` `EPERM` 清理用例）、Linux POSIX 权限测试、8 组 `deploy/test-install.sh` 与 7 组真实 `platform-systemd` 验收；推送主线/发布流程将在 GitHub Actions Ubuntu runner 上完整通过 `ci.yml` 门禁。
- **未运行（未在真实生产/资金环境实测）**：
  - 真实以太坊主网资金、真实冷钱包/Safe 实链部署与签发；
  - 真实 CoW OrderBook、ParaSwap V6.2、Pendle V4、Curve Router NG、私有 Builder 与 Flashbots MEV-Share 主网实盘广播；
  - 真实 Binance 实盘账户 `STRCUSDT` 下单、对冲、ADL 处置与资金费结算；
  - 真实飞书线上机器人推送；
  - Linux `systemd` 生产服务器实机部署与长期巡检观察。
