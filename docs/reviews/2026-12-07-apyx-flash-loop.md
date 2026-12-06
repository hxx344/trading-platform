# Apyx apyUSD 单块原子循环贷接针（ApyxFlashLoopVault）R3 审查记录

- **日期**：2026-12-07
- **目标版本 / 回滚版本**：`v0.198.0` / **`v0.197.1`**（`dc2e2884`，`sudo bash install.sh --version v0.197.1`；本次未修改 `contracts/ApyxCowVault.sol`、`apyx-exec.sqlite`（v2）、`apyx-wallet.json`、`apyx.sqlite`、`config.json`、`secrets.json`、`deploy/install.sh` 与 systemd 单元，新增独立库 `apyx-flash-loop.sqlite` 与 `0o600` 凭据文件 `apyx-flash-loop-{wallet,setup,known}.json` 会被旧版安全忽略，可零迁移直接回退 `v0.197.1`）
- **风险等级**：**R3（高风险）** — 新增以太坊主网冷热分权循环贷合约 `contracts/ApyxFlashLoopVault.sol`、ParaSwap V6.2 + Pendle V4 + Direct Curve/Vault 三路比价路由、多 Builder 私有 Bundle 扇出（`X-Flashbots-Signature`）、低延迟 WS `newHeads` 监听、独立执行引擎与 Binance `STRCUSDT` L205 双向防撞、以及 `#/apyx/flash-loop` 工作台页签。
- **审查方式**：采用 **四轮完全上下文隔离的只读独立 R3 审查**（前 3 轮分「合约与后端」「前端与交付」双轨新开只读审查员，第 4 轮新开只读跨端增量终审员复核唯一残余跨端契约项）：第 1 轮对抗全审 → 修复并补全失败回归 → 第 2 轮逐项复核与并发/竞态深挖 → 精准收口 → 第 3 轮后端双轨通过（`P0=0, P1=0`）、前端暴露 1 项前后端 `manualDeLoop` 跨端 L091 契约 P0 → 对齐契约重做硬锁并补单测 → 第 4 轮终审以 **`P0=0, P1=0, P2=0, P3=0`** 全部通过合并门槛；随后变基对齐 `origin/main`（`v0.197.1` / `dc2e2884`）适配上游 `broadcastSignedTransaction({ raw, hash })` 与 `eth-browser-wallet.ts` 签名并重跑全部检查。
- **变更范围（基线 `origin/main = dc2e2884`）**：
  - 合约与编译：`contracts/ApyxFlashLoopVault.sol`、`contracts/test/ApyxFlashLoopMocks.sol`、`scripts/apyx-flash-loop-compile.ts`、`src/apyx/flash-loop-artifact.ts`、`src/apyx/flash-loop-deploy.ts`
  - 后端引擎与接线：`src/apyx/flash-loop-{types,router,builder,watcher,wallet,store,engine}.ts`、`src/apyx/contracts.ts`、`src/apyx/http.ts`、`src/service/{apyx,independent-trade-requests,main}.ts`
  - 前端与替身：`web/src/apyx-flash-loop-form.ts`、`web/src/ApyxFlashLoopTab.tsx`、`web/src/{ApyxPage,DomainTradeRecovery}.tsx`、`web/src/{apyx-exec-form,eth-browser-wallet,route-parse}.ts`、`web/src/styles.css`、`scripts/dev-apyx.ts`
  - 测试与文档：`test/apyx-flash-loop-{contract,infra,engine,page}.test.ts`、`docs/apyx.md`、`docs/frontend.md`、`docs/reviews/2026-12-07-apyx-flash-loop.md`

## 一、已核实内容

1. **Solidity 合约零信任与冷热分权防线（D1/D4）**：
   - `contracts/ApyxFlashLoopVault.sol`（`solc 0.8.30 / optimizer 200 / cancun / metadata none`，`22,555 B < EIP-170 24,576 B`，`0` immutables）在首轮 R3 独立审查即以 **0 P0 / 0 P1** 通过：硬编码主网白名单协议常量（构造 `assert` 校验 `MORPHO_MARKET_ID`）、禁用任意 `setRouter(address)` 与 `delegatecall`、`Ownable2Step` 禁用 `renounceOwnership`、拒收 ETH、单次回调锁 `_expectedCallback` 在进入回调首行校验 `msg.sender == MORPHO` 并清零、调用白名单聚合器前精确授权并在调用后归零断言残余授权 `0`、后置全量余额守恒 + 512 位防溢出交叉相乘买价/卖价跨边隔离 + 边际/全仓双重 LTV 与 `ownerMaxTotalDebtUsdc` 硬顶、Morpho `SharesMathLib.toAssetsUp`（`+1 / +1e6` 虚拟偏移）对齐、`onMorphoRepay` 零闪电贷平仓与 `onERC721Received` 严格门控 `UNLOCK_RECEIPT`。
2. **凭据隔离、路由与多 Builder 提交边界（D3/D4）**：
   - 全部 `/api/apyx/flash-loop/*` 严格经 `requireSession` 拦截只读令牌（403）与 `exactKeys` 校验；热钱包私钥、独立 `flashbotsIdentityKey` 与自定义 `rpcUrl`/`wsRpcUrl` 严格存于 `0o600` 文件并落实 L207 删密核验；`FlashLoopConfig` 仅允许纯净源站 `https://<host>` `builderEndpoints`，杜绝凭据落入 SQLite 或 HTTP 响应。
   - `bundle`/`private_tx` 绝不滑落公开内存池，保守白名单区分确定性拒收与传输不确定结果；`src/apyx/*` 零 `AbortSignal.any` 调用（L206）；与既有 CoW `ApyxExecEngine`、`oil`、`native-spread`、`aster-wick`、`mev` 双向 L205 与钱包地址互斥完全闭环。
3. **打包、组件指纹与前端 CSP（D5/D7）**：
   - `deploy/package.sh` 不打包 `contracts/`、`scripts/apyx-flash-loop-compile.ts`、`scripts/dev-apyx.ts` 与 `test/`；`deploy/component-digests.mjs` 实测仅 `executor` 指纹变化，`control`/`market`/`dex` 零变更；`web/src` 零内联 `style=`、零 `<script>`、零 `<img>`，`ApyxFlashLoopTab` 独立懒加载分块无字节码或 Node 依赖泄漏。

## 二、四轮独立 R3 审查发现与处置汇总

| 轮次 | 轨道 | 级别 | 位置 | 摘要与处理 |
| --- | --- | --- | --- | --- |
| 第 1 轮 | 合约与后端 | **P0**（4 条） | `flash-loop-builder.ts` / `flash-loop-engine.ts` / `flash-loop-types.ts` / `flash-loop-store.ts` | Builder 传输超时/5xx 误标 `rejected` → 新增 `disposition:'accepted'\|'rejected'\|'unknown'` 仅确定拒收才回退；多仓 `emergencyByLtv`/`closeAll` 短路 `positionId` 漏平空单与双计盈亏 → `positionId=null` + BigInt 按抵押占比守恒分摊逐仓平空；`reconcilePendingTxs` 无锁并发重入与重启未补平 `unwinding` 空单 → 串行 `reconcileQueue` + 事务内重查 `inflight` + `deloop` 单事务合并 + `runBootRecovery` 补平空单；`FlashLoopConfig` 明文落库 `wsRpcUrl`/带路径 `builderEndpoints` → 移除 `wsRpcUrl` 收口至 `0o600` 钱包并限定纯净源站 `https://<host>` |
| 第 1 轮 | 合约与后端 | **P1**（6 条）/ **P2**（5 条） | `ApyxFlashLoopVault.sol` / `flash-loop-engine.ts` / `flash-loop-store.ts` / `http.ts` / `flash-loop-router.ts` | 解析 Morpho `Borrow` 事件精确份额 + L054 `minBlockNumber` 校验 + 虚拟偏移兜底换算；新增 `revert_reset_nonce` 与 `POST .../reset-reverts`（`fl-reset-reverts`）；`listPendingExecTxs` 隔离 `deploy` 并终结失败/重置部署；`bundle` 判 `dropped` 须 `deadline+2` 且连续 2 轮空回执 + 报价后重算 `targetBlock`/`deadlineBlock`；强化 `busySymbols()` 与 `manualTrigger` 统一安全门禁；合约 `_toBorrowAssetsUp` 对齐 `+1/+1e6`、`ethPriceUsd` 透传、`entry_vault_rate_18` 18 位持久化、`queryAndUpsertUnlock` 区分合约 revert 与瞬态 RPC 错、`confirmBinanceAccount`/`forceCloseShortOnly`/`resetWallet`/L206 扫描补齐 → 全部关闭并补回归 |
| 第 1 轮 | 前端与替身 | **P0**（2 条）/ **P1**（3 条）/ **P2**（5 条）/ **P3**（4 条） | `ApyxFlashLoopTab.tsx` / `apyx-flash-loop-form.ts` / `eth-browser-wallet.ts` / `ApyxPage.tsx` / `dev-apyx.ts` | 修正 `ownerDeLoop` `repayShares=0` 零还债语义与有负债硬拦截（及 `dev-apyx.ts` 同步）；`handleManualDeLoop` 冻结 `sessionId`/`mode`/仓位并复核防漂移（L202）；`parseBuilderSummaryBadge` 对齐顶层 `BuilderEndpointResult[]` 数组；`handleSaveConfig` L089/L204 完整收敛并透传 `onCommit`；RPC 局部更新仅发变动项、显式勾选才发 `null`；快捷卡改参清 `exportedCall`、收紧 `accepts`、`eth-browser-wallet` 命名空间隔离、18 位精度与受控 `<details>`、净空单判定与观察演练、接入 `fl-reset-reverts` 与 P0-4 联动 → 全部关闭并补回归 |
| 第 2 轮 | 后端 | **P0**（2 条）/ **P1**（3 条）/ **P2**（2 条） | `flash-loop-builder.ts` / `flash-loop-engine.ts` / `flash-loop-store.ts` | 新增 `recordSubmitOutcome` 事务重查防发单返回覆写已结清交易（L089）；`deloop` 确认移除 `enableBinanceHedge` 门控无条件平清既有空单；Builder 切换保守白名单 `isDeterministicJsonRpcReject`（`-32603`/`already known`/`context deadline exceeded` 判 `'unknown'`）并增 `notSent`；`deloop` 严禁覆写 `attention` 状态；`dismissPosition` 拦在途对冲并同事务清理关联 `inflight`/`unknown` 对冲单解除死锁；部分 `deloop` 守恒扣减 `borrowSharesRaw`；`finalizeDeployTxs` 按 `(operator, nonce)` 终结多次加速部署 → 全部关闭并补回归 |
| 第 2 轮 | 前端 | **P0**（1 条）/ **P1**（1 条）/ **P2**（2 条）/ **P3**（3 条） | `ApyxFlashLoopTab.tsx` / `apyx-flash-loop-form.ts` | `handleManualDeLoop` 对齐后端 `hasLiveToClose` 并在观察语义严格固定传 `confirmWallet:'observe'`；`buildFlOwnerDeLoopRequest` 在 `currentBorrowShares === null` 严格 fail-closed；空仓禁用「带入全仓」；收紧 `fl-reset-reverts` `accepts`；`builderEndpoints` `origin` 去重、移除未读 `repayShares` 比价框与 `recovered` 守卫 → 全部关闭并补回归 |
| 第 3 轮 | 后端 + 前端 | 后端 `P0=0, P1=0, P2=1, P3=1`；前端暴露跨端 **P0**（1 条）+ **P2**（1 条）+ **P3**（1 条） | `flash-loop-engine.ts` / `ApyxFlashLoopTab.tsx` / `apyx-flash-loop-form.ts` | 跨端 P0：`manualDeLoop` 先刷 `refreshWalletOnchainState` 再校验、未知态 fail-closed、向 `executeDeLoopInternal` 传入 `allowedMode` 并在 `enqueueTxWork` 临界区内硬锁绝不允许 `'observe'` 升级实盘；前端增 `flashLoopDeLoopBlocker` 纵深防护、`accepts` 基线对齐确认后 `cur`、补齐 `dismissPosition` 409 与 `reloadWalletFromDisk` 遗留部署结清及回归单测 → 全部关闭 |
| 第 4 轮 | 跨端增量终审 | **`P0=0, P1=0, P2=0, P3=0`** | 上述终轮增量 | 全部项 100% 闭环、零新回归，**通过 R3 合并门槛** |

## 三、验证证据

- **已运行（变基对齐 `origin/main = dc2e2884` / `v0.197.1` 并完成全部修改后）**：
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：退出码 `0`
  - `pnpm build:web`（`vite v8.2.2`，`ApyxFlashLoopTab` 独立懒加载分块 `30.67 kB` gzip）：退出码 `0`
  - Apyx 全量 14 套单测（含新增 `test/apyx-flash-loop-{contract,infra,engine,page}.test.ts` 及既有 `apyx-*` 全部 10 套）：全部通过（0 失败，0 跳过）
  - 跨模块边界测试（`test/executor-modules.test.ts`、`test/http.test.ts`、`test/module-switch.test.ts`、`test/trade-request-main.test.ts`）：全部通过（0 失败）
  - `node deploy/component-digests.mjs .`：仅 `executor` 指纹变化，`control` / `market` / `dex` 与 `v0.197.1` 零变更
  - 真实浏览器双视口验收（`scripts/dev-apyx.ts` 端口 `4758` 已配置与 `4759 --unconfigured` 未配置，`1280×800` 与 `390×844`）：5 页签切换、ParaSwap 开仓与 Pendle 平仓三路比价、`3/3 Builder 受理` 与 `2/3（1 传输未知）` 徽标、`ownerDeLoop` 零还债提示与 Safe JSON 导出、`UnlockReceipt` 追踪、既有监控/CoW 页签零回归与未配置一键部署向导均通过；双视口均零整页横向溢出、零 `[style]`、零 `<img>`、零 console/pageerror/CSP 报错
- **未运行**：
  - 本机为 Windows，依赖 Linux POSIX 权限/符号链接的测试、`deploy/test-install.sh` 与 `deploy/test-platform-systemd.sh`（交由 GitHub Ubuntu CI 验证）
  - 以太坊主网真金白银部署广播、Foundry Mainnet Fork 实盘 calldata 冒烟与真实 Binance `STRCUSDT` 实盘账户对冲（实盘上线前请先在主网 Fork 与观察模式小额验证）
