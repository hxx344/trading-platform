# R3 审查记录 · 总览排噪、手动仓位标记与资产账本后台自动同步

2026-12-18，基线 `1d876cab`（`v0.319.1`，原独立审查在 `e1c48094` `v0.318.2` 上完成，无重叠文件变基对齐至 `1d876cab`），提交区间 `1d876cab..0fd7300a`（功能基线 `8df1d774`、首轮修复 `6c426c31`、二轮修复 `0fd7300a`）。

## R3 变更前四项说明

1. **用户可见行为**：
   - 资产账本新增服务端后台定时同步（启动 30 秒后开始、每 5 分钟同步一次、异常指数退避封顶 30 分钟、停机通过 `AbortSignal` 立即中止），不再依赖打开资产页。
   - 原生跨所页「未配平单腿敞口」支持标记/取消手动持仓，仍计入分标的净 Delta 与总敞口，但不计入待核、不触发敞口预警；减仓收紧上限、加仓转 `manualStale` 需重新确认、平仓/余量归零/规则接管时自动清理。
   - 全平台总览将纯模拟、观察、影子模式的模块灰显并标「不计入」（`simulated: true`），排除出健康度计数与策略定级；保留任何实盘仓位、真实停机、故障或链上在途交易的告警与保证金水位。
   - 原生跨所任务因价格越界、盘口暂缺、发送前校验等原因零成交结束时归为 `job-native`（P2 进度，不要求确认），不再触发 P0 故障告警。
2. **影响面**：执行器模块表 `native_manual_positions` 与 `POST /api/native-spread/manual-position` 写接口、组合口径（`src/dual-leg/native-portfolio.ts`）、总览汇总（`src/service/global-risk.ts`、`web/src/overview/*`）、资产后台同步与取消路径（`src/asset/*`、`src/dex/ipc.ts`、`src/service/module-registry.ts`、`src/service/domain-assembly.ts`）、飞书告警分级（`src/service/feishu.ts`）、原生跨所页（`web/src/native-spread/NativeSpreadPage.tsx`）及对应文档与测试。
3. **失败路径与回滚**：
   - 手动标记表初始化失败独立隔离，不阻断自动规则运行；写操作与刷新清理全程受单写者租约围栏（`pairExecution.fence`）保护，失锁返回 503 `writer_lost`、读取失败不删标记、不完整快照禁止新增标记（409 `native_portfolio_incomplete`）。
   - 后台资产同步复⽤既有跨进程同步锁与 30 秒节流，停机取消不将健康源误写成同步失败，错误日志经 URL/凭据/IP 脱敏。
   - 回滚版本：`v0.319.1`（`1d876cab`）。旧版本不读取 `native_manual_positions` 表，可直接回退，无需数据迁移；回退后未配平单腿重新按全量待核展示。
4. **本次不做**：不改动下单、平仓、对冲、恢复与 CrossEx 复核逻辑；不回溯降级已落盘的历史未确认 P0 告警；不在此批处理 `cockpit-wiring` 急停读取 Apyx Kyber 嵌套字段的独立既有缺陷。

## 审查结论与处置

- **第一轮独立只读审查**（`e1c48094..f42a8db0`）：P0 = 0，P1 = 8，P2 = 3，P3 = 1（未通过，全部修复于 `b7c4f810`）。
  1. `[P1-1]` 活跃规则单腿残仓（对侧 0 仓）与美股合约未归属 `ruleId`：已修复，配对前即对匹配规则单腿赋 `ruleId` 并在 `manualState` 拦截。
  2. `[P1-2]` `native_manual_positions` 建表失败拖垮 `createNativeRules`：已修复，建表独立 `try/catch` 隔离并维护 `manualTable` 守卫。
  3. `[P1-3]` `markNativeManual` 缺单写者围栏与完整快照门槛：已修复，写入走 `pairExecution.fence` 且 `manual: true` 要求 `summary.complete === true`。
  4. `[P1-4]` `pruneManualMarks` 缺单写者围栏、未按余量归零删除/减仓收紧：已修复，纳入 `fence`、捕获 `WriterLostError`，完整读取按 `view.unmatched` 清理与收紧。
  5. `[P1-5]` MEV `halt(reason)` 降为 `observe` 后被误判为纯观察：已修复，仅 `haltReason === '用户停止'` 为正常停机，故障/异常停机/未结链上交易/预留 Gas 均保持计入。
  6. `[P1-6]` CEX 接针实盘残留丢失保证金/守卫、Apyx 漏计 `halted` 与链上在途：已修复，保留有实盘残留的保证金与告警，计入 `pendingApproves`/`pendingVaultTxs`/`pendingFinalityTxCount` 与 `halted`。
  7. `[P1-7]` `cachedAssetPositions` 未映射 `hyperliquid` 子盘导致手动仓位双算：已修复并进入二轮完善。
  8. `[P1-8 / P2-1]` 后台资产同步停机无法中止在途请求与错误日志未脱敏：已修复，`assetModule` 接入 `beginStop` + `AbortSignal`，日志接入 `redactDiagnostic` + `redactClientAddresses`。
  9. `[P2-2]` `zeroFill` 接受空串或单点、未校验两腿明细：已修复，收紧为 `/^0+(?:\.0+)?$/` 并校验 `legs.length === 2`。
  10. `[P2-3]` 页面在不完整快照下未禁新标、`manualStale` 缺取消按钮：已修复并在双视口浏览器验收覆盖。
  11. `[P3-1]` 未用变量、循环贷摘要口径及模拟模块不得标红：已修复。
- **第二轮独立只读复审**（`f42a8db0..b7c4f810`）：P0 = 0，P1 = 2，P2 = 3，P3 = 2（未通过，全部修复于 `66a1d400`）。
  1. `[P1-1]` `hyperliquid/io` 单向映射破坏 `native-spread` `hyperliquid` 去重，且去重单测 mock 结构缺 `accounts` 层未触发步骤 13：已修复，改为按别名组去重（`hl-xyz`/`xyz`、`entropy`/`hyperliquid`、`rh-lighter`/`rh`），并以真实 `HubPositions` 结构与未覆盖仓位 `xyz:META` 补测。
  2. `[P1-2]` Apyx 循环贷漏读 `wallet.lastError` 及未打包实盘 `prepared`/`inflight` 交易：已修复并补测。
  3. `[P2-1]` 每轮新建 `abortableFetcher` 破坏 `WeakMap<Fetcher, ...>` 缓存与 429 冷却：已修复，改用 `AsyncLocalStorage<AbortSignal>` 保持 `boundFetcher`/`boundSharedFetcher` 稳定引用，单测验证两轮带不同 `AbortSignal` 的 `sync` 共用 Hyperliquid `perpDexs` 缓存。
  4. `[P2-2]` `dexAccounts` 未接入取消信号且 `problem` 分支写库前缺取消检查：已修复，全链路透传 `signal` 并补测。
  5. `[P2-3]` 活跃规则接管已标手动的单腿时未清除旧标记、停规则后可能复活：已修复，`pruneManualMarks` 在 `leg.ruleId !== null` 时删除旧标记并补测。
  6. `[P3-1]` MEV 仅 `reservedEth > 0` 时文案显示「0 笔未结清交易」：已修复为「观察模式（仍有预留 Gas 未释放）」。
  7. `[P3-2]` `syncVariational` 未将 `signal` 透传到 `usdcQuote`：已修复并验证取消后不回退 Coinbase。
- **第三轮独立只读复核**（`b7c4f810..66a1d400`）：**P0 = 0，P1 = 0，P2 = 1，P3 = 2（通过 R3 合入门槛）**。上轮 7 项全部确认闭环；以下非阻塞项登记留痕：
  1. `[P2 登记]` `src/asset/store.ts:442`：`positionsService.refreshForSnapshot` 在 `syncSignal.run` 上下文内触发，当前生产仅在服务停机时向 `store.sync()` 传 `stop.signal`，无线上影响；若未来新增单次请求超时型 `signal` 调用方，应改用 `syncSignal.exit(...)` 避免连带取消共享 `positions` 刷新。
  2. `[P3 登记]` `src/service/global-risk.ts:1202`：若上游意外返回空字符串 `onchain.error = ""`，`??` 不会回退 `wallet.lastError`，后续可改为 `cleanText(onchain?.error, 90) ?? cleanText(wallet?.lastError, 90)`。
  3. `[P3 登记]` `test/global-risk.test.ts:1454-1523`：可后续顺手补充 `rh-lighter ↔ rh` 与 `hyperliquid/xyz ↔ xyz` 的同构去重用例。

## 验证

- 已运行：
  - `pnpm check`（变基对齐 `1d876cab` 后于 `0fd7300a` 重验通过）
  - `pnpm build:web`（变基对齐后重验通过）与无头浏览器 1280×800 / 390×844 双视口验收 `web/browser/overview.test.mjs`、`web/browser/native-accounts.test.mjs`（全部通过）
  - 后端单测 `node --test --test-reporter=dot` 覆盖 `global-risk`、`feishu-alerts`、`asset-auto-sync`、`asset-sync`、`asset-positions-service`、`asset-sources-variational`、`asset-dex-spread`、`asset-sources-hyperliquid`、`asset-sources-rh-lighter`、`executor-modules`、`native-spread`、`trading-module-http`、`trading-module-manifest`、`daily-report-collector`、`daily-report-delta`（全部通过，变基后已复跑核心受影响套件）
  - `git diff --check`（通过）
- 未运行：Windows 原生未跑全量 `pnpm test` 与 Linux 专项（POSIX 权限、systemd、安装脚本），交由主线 GitHub Actions Linux CI 验收；未触碰真实交易所账户与生产服务器。
