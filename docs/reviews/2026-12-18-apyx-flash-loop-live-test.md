# apyUSD 循环贷主网小额实盘开仓与平仓闭环试单

2026-12-18，R3。回滚目标为 `v0.323.0`（提交 `cf78fd9f`，已核实正式发行版 8 个签名附件完整；无 `MorphoLoopVault` v2 合约字节码变更，无 `apyx-flash-loop.sqlite` 表结构变更，`FLASH_LOOP_SCHEMA_VERSION = 1` 与既有生产库完全兼容）。因 `fl_commands.operation` 为开放文本列，回退后旧版可直接接管已开出的活跃实盘试单仓位并继续追踪、平仓与平空；回滚前须等待在途链上交易与 Binance `STRCUSDT` 对冲委托结清，保留原账本与钱包文件。

## 背景与范围

- **用户目标**：在不启动自动接针会话（`stopped` / `paused`，含冷启动默认 `mode === 'observe'`）或 `running + live` 下，支持以 `5–1,000`（`USDC` / `apxUSD`）小额自有本金发起 1 笔真实以太坊主网 `MorphoLoopVault` 单块原子循环贷开仓试单，且在全运行态（`stopped / paused / running / halted` × `observe / live`）支持实盘平仓闭环测试（全部平仓 `closeAll`、单仓 `positionId`、按比例部分平仓 `closeRatioPct` 安全 LTV 求解、自定义 `withdrawApy`/`withdrawApyRaw` + `repayShares`、白名单路由选优与仅平空 `forceCloseShortOnly`），并提供纯只读一体化开/平仓预检报价接口。
- **改动文件**：`src/apyx/flash-loop-types.ts`、`src/apyx/flash-loop/{types,context,wallet-rpc,pricing-gates,open-loop,exit-keeper,reconcile-tx,lifecycle}.ts`、`src/apyx/flash-loop-engine.ts`、`src/apyx/http.ts`、`src/security/step-up.ts`、`src/service/cockpit-wiring.ts`、`web/src/{ApyxFlashLoopTab.tsx,apyx-flash-loop-form.ts,DomainTradeRecovery.tsx}`、`scripts/dev-apyx.ts`、`test/{apyx-flash-loop-engine,apyx-flash-loop-infra,apyx-flash-loop-page,security-audit,global-risk}.test.ts`、`docs/apyx.md` 及本文件。不改链上合约、不改 SQLite DDL、不放宽常规自动策略本金下限（`[100, 1_000_000]`）、不放宽只读令牌 403 与 Step-Up 边界。
- **四轮独立只读审查与变基对齐**：
  - **首轮双轨高深度独立审查**（基线 `c1cd32e4..ad7c5cb0`，后端与安全 + 前端/契约/测试两路隔离上下文只读深审）：发现 P0=1、P1=10、P2=7、P3=4。
  - **首轮修复与二轮独立深审**（增量 `ad7c5cb0..f6046e8d`，含直接调用链核查）：确认首轮问题闭环，新检出 P0=1（`P0-R2-1`）、P1=1（`P1-R2-1`）、P2=2（`P2-R2-1/2`）、P3=3。
  - **二轮修复与三轮独立增量复审**（增量 `f6046e8d..7482ac2a`）：确认二轮 7 项全部闭环，结论 **`PASS`**（P0=0、P1=0、P2=2、P3=0），新检出 `P2-R3-1` 与 `P2-R3-2`。
  - **三轮 P2 补修与四轮轻量独立增量复核**（增量 `7482ac2a..113b1069`）：确认 `P2-R3-1` 与 `P2-R3-2` 全部闭环、无需升级深审，最终结论 **`PASS`（P0=0、P1=0、P2=0、P3=0）**。
  - **主线对齐**：合入前主线从 `v0.322.0`（`c1cd32e4`）推进至 `v0.323.0`（`cf78fd9f`，含总览快路径与底栏行情设置）。变基至 `cf78fd9f` 时仅处理 `src/apyx/flash-loop-engine.ts` 导入行与 `test/global-risk.test.ts` 末尾追加测试两处纯增量并集冲突，对应变基后提交为 `34530bff`、`caefcc3a`、`158cbac7`、`e33a8917`，并在最终代码上复跑全套必要检查通过。

## 审查发现与处置

| 轮次与编号 | 问题与影响 | 处置与失败路径验证 |
| --- | --- | --- |
| R1 `P0-1` | `stopped + observe` 下全局 Kill-Switch 与 `stop()` 未抢占签名前在途 `liveTestOpen`，且已落盘未决交易/对冲未 fail-closed 返回 `unknown` | 新增 `preemptInFlightLiveTestOpens()` 推进 `controlEpoch` 并中止在途试单控制器；`cockpit-wiring.ts` 与 `engine.stop()` 同步抢占并对在途交易/对冲返回 `unknown`；已由 `test/apyx-flash-loop-engine.test.ts` 与 `test/global-risk.test.ts` 验证 |
| R1 `P1-1~4`、`P2-1~4`、`P3-1` | 预检可能写共享状态；路由报价更差未二次缩量收敛；`closeAll` 与部分平仓参数未互斥、满额撤押欠还 `borrowShares`、实时平仓 RPC 故障未 fail-closed；`maxBuyPrice<=0`、多仓单仓越界、最小补足份额求解与实盘熔断 `halt_mode` 边界 | 新增只读链上快照与只读 L205 核验保证 `liveTestPreview` 零状态污染；开仓预检补齐二次缩量收敛与 `maxBuyPrice<=0` 闭环拦截；平仓互斥校验、满额撤押拦截、单仓限额与 RPC 失败返 `502 rpc_unavailable`、`halt_mode='live'` 统一落盘；均补齐引擎失败路径回归 |
| R1 `P1-5~10`、`P2-5~7`、`P3-2~4` | 前端自定义全仓 18d 精度丢失、比例平仓 `positionId` 残留、确认前未同步 `/state` 与预检防漂移、并发重入锁与卸载/切态中止 | 修复 18d `formatRawToken`、自动校验清理 `positionId`、加装 `liveTestActionLockRef` 与 `unmountAbortRef`、预检与确认态双端状态同步；补齐 `test/apyx-flash-loop-page.test.ts` 与桌面/移动端 Playwright E2E |
| R2 `P0-R2-1` | 排队等待 `lifecycleQueue` 的 `liveTestOpen` 尚未登记 `liveTestOpenAbortCtrls` 与捕获 `entryEpoch`，可能绕过 Kill-Switch 或省略 `expectedSessionId` 的 `stop()` 抢占 | 在入队 `lifecycleQueue` 前同步捕获 `entryEpoch` 并仅为新请求登记控制器（外层 `finally` 精确清理），`busy()`/`preemptInFlightLiveTestOpens()`/`stop()` 同步覆盖排队与运行态；补齐 Kill-Switch 与 `stop()` 双排队抢占测试 |
| R2 `P1-R2-1` | `handleLiveTestOpen`/`handleLiveTestClose` 使用渲染闭包旧键而非刚拉取的 `beforeState` 校验预览缓存新鲜度 | 在 `buildOpenPreviewKey` 补齐 `binance.account` 并改以 `beforeState` 现算 `beforeOpenKey`/`beforeCloseKey`；在 `test/apyx-flash-loop-page.test.ts` 增加处理器级静态防回退断言 |
| R2 `P2-R2-1/2`、`P3-1~3` | `public_rpc` 误用预签 `liveRpc`；单次试单信号传入共享 `recoverOnBoot` 且 `wallet-rpc` 中止覆写共享 `onchainError`；18s 预检超时误返 500；`confirmedLiveWallet` 未归类 `isLiveOp`；`shutdown()` 未同步中止试单集合 | `open-loop.ts` 构造绑定 `submitSignal` 的独立 `submitRpc`；`recoverOnBoot` 改传 `ioStopCtrl.signal` + `awaitWithAbort`；`wallet-rpc.ts` 补 `signal.aborted` 守卫；`liveTestPreview` 内部 18s 超时返 `504 preview_timeout`；`manualDeLoop` 将 `confirmedLiveWallet` 纳入 `isLiveOp`；`shutdown()` 同步中止全部试单控制器 |
| R3 `P2-R3-1/2` | `refreshL205Status` 在抢占中止期间仍可能覆写 `l205BlockedReason` 并前推 `lastL205CheckAt`；部分 R2 边界缺少直击挂起点的失败路径测试 | `wallet-rpc.ts` 在 `refreshL205Status` 入口、全部 4 处异步返回及 `catch` 加装 `abortedRestore()`，并补齐 `refreshWalletOnchainState` 读取返回路径 `signal.aborted` 守卫；新增 7 项失败路径边界子用例全部实跑通过 |

## 已运行与未运行检查

- **已运行（Windows 原生 Node 24 / pnpm 11.25.0，未使用 WSL）**：
  - 变基前基线与多轮修复：`pnpm check`、`pnpm build:web`、`test/apyx-flash-loop-engine.test.ts`、`test/apyx-flash-loop-infra.test.ts`、`test/apyx-flash-loop-page.test.ts`、`test/security-audit.test.ts`、`test/read-token.test.ts`、`test/global-risk.test.ts` 全部通过；离线替身 `scripts/dev-apyx.ts` 无头 Playwright 桌面（`1280×800`）与移动（`390×844`）端到端闭环验收通过（含未绑定 L216 拦截、绑定后开仓、一键带入平仓、25% 比例预览与平仓结清，0 页面/CSP 错误、0 内联样式、0 横向溢出）。
  - 变基至 `v0.323.0`（`cf78fd9f`）后最终代码（`e33a8917`）：`pnpm check`、`pnpm run lint:ts`、`pnpm build:web`、`node --test --test-reporter=dot test/global-risk.test.ts test/apyx-flash-loop-infra.test.ts test/apyx-flash-loop-page.test.ts test/security-audit.test.ts test/read-token.test.ts`、`node --test --test-reporter=dot test/apyx-flash-loop-engine.test.ts` 全部通过。
- **未运行及原因**：
  - 未连接真实以太坊主网、真实私有 Builder 或真实 Binance `STRCUSDT` 实盘账户发单，未执行服务器 SSH 或部署操作；待 `v0.324.0` 正式版发布后由用户自行更新生产服务器并执行首次小额实盘试单闭环验收。
  - Linux 全量 `pnpm test`、POSIX 专项测试、跨平台构建与正式版签名由发布提交触发的 GitHub Actions `ci.yml` 与 `release.yml` 把关。
