# CrossEx 通用跨所双腿组合与精简自动调仓 · R3 审查记录

- **日期**：2026-12-19
- **等级**：R3（涉及双腿下单、平仓、杠杆、自动调仓与资金边界）
- **审查区间**：`origin/main`（`80f6978a`，`v0.328.5`）.. `059735dd`
- **提交链**：
  - `effe2366` `feat(crossex): 扩展通用跨所双腿组合执行并合入精简自动调仓`
  - `eb8386fd` `fix(crossex): 修复独立 R3 审查发现的全部 P0/P1 与主要 P2 阻断项`
  - `059735dd` `fix(crossex): 修复增量复审发现的绑定通配符查询、首片拒单回执与 4 项 P2`
- **回滚基线**：`v0.328.5`（`80f6978a`；零 SQLite DDL 变更，纯旧 3 个 KORU 合约持仓且关闭自动调仓时可无损直接回退；存在非 KORU 持仓、`cx-` 任务或 `rebalance.pending` 时须先平仓/核清，已登记 `src/service/rollback-rules.ts`）。

## 审查轮次与结果

1. **首轮独立 R3 审查（`origin/main..effe2366`，`pro` 只读子代理 `f36795f0`）**
   - 发现 **6 项 P0** 与 **5 项 P1**，以及若干 P2/P3，全部已在 `eb8386fd` 修复并补齐回归测试：
     - **P0-1**：`rebalance.ts` 在 `account.openBlocked` 时无论 `cap` 或 `trim_anchor` 均置 `maxSafeAddUsd = 0; cappedByRisk = true`，禁止发出 `action: 'add'`。
     - **P0-2**：`generic-exec.ts` 在 `legB` 发单前补齐 `requireCurrent(hedgeAcc)`、盘口/标记价/规则/容量时效、`openBlocked`、`minNotional`/`maxLimit`/`step`/`capacity` 与 `walkBook` 滑点检查。
     - **P0-3**：`rebalance.ts` 对 `reduce`/`trim_anchor`/`add` 均校验盘口 `at`（6s）与规则 `ruleAt`（30s），`add` 另校验 `capacityError`/`capacityAt`（6s）。
     - **P0-4**：`generic-exec.ts` `applyGenericTerminal` 改用 `intentSymbol(order)` 避免同所自定义组合串腿记账。
     - **P0-5**：`service.ts` 首次绑定传 `() => ['*']` 核验全量持仓与挂单，换密钥传 `trackedRotate`（首轮通配符查询 `readLeverage` 问题在第二轮闭环）。
     - **P0-6**：`execution.ts` `verifyHandoffConflict` 拦截 `rebalance.pending`、改用 `isFlat(positions, positionsBySymbol)` 并清空 `s.ownedBySymbol`。
     - **P1-1**：`use-crossex-books.ts` 兼容服务端携带 `legASymbol`/`legBSymbol` 的 legacy KORU SSE 帧。
     - **P1-2**：`rebalance.ts` + `service.ts` 终态后复核实仓失败与多片部分成交后续拒单不误记为 `rejected`。
     - **P1-3**：`service.ts` `currentActivePair()` 仅在任务活跃/待核时优先 `job.plan`；新增 `control` 的 `reconcile-rebalance` 独立核对入口与前端按钮。
     - **P1-4**：手动 `rebalance` 接 `assertCanSend`（`killFence`），加仓调仓接 `checkL205`；`generic-exec` 按两腿 USD 名义额检查/预留且 `pending`/`ioc` 未清时不释放；`l205-wiring.ts` 按 `syms.length` 分摊。
     - **P1-5**：`pair.ts` 统一导出 `PAIR_RATIO_MAX`、`REBALANCE_LIMITS`、`DEFAULT_REBALANCE_CONFIG`，前后端共用同一套边界。
     - **P2/P3 同步修**：`global-risk.ts`、`generic-exec.ts`（撤单提前退出、`intentB` 拒单复位 `inBatch`、`intentA` 拒单尊重停止态）、`CrossExRebalanceCard.tsx`（配置同步与 `qty` 模式展示）、`service.ts`（收盘窗口平衡后落盘 `lastAutoNyDate`、`rebalance-config` 保护 `activePair`）、`module.ts`（非法 `legA`/`legB` 返回 400）、`docs/crossex.md` 与 `rollback-rules.ts`（`ROLLBACK_KNOWN_RELEASES_THROUGH = 'v0.329.0'`）。

2. **第一轮增量复审（`effe2366..eb8386fd`，`flash` 只读子代理 `9a03a685`）**
   - 发现 **1 项新 P0**（`setup` 首次绑定 `() => ['*']` 被传入 `readLeverage`）、**1 项新 P1**（`onDispatched` 调用早于 `place()` 导致首片 `OrderRejected` 误记 `accepted`）及 **4 项 P2**（多片部分成交后拒单覆写 `lastResult`、前片 L205 预留在 `resolvePendingRebalance` 后未即时释放、自动调仓未接 `killFence`、`global-risk.ts` 对非 legacy 组合误报残腿），全部已在 `059735dd` 修复并补回归测试。

3. **第二轮增量复审（`eb8386fd..059735dd`，`flash` 只读子代理 `477f7121`）**
   - 全部 6 项问题确认闭环，**无新增 P0/P1**，结论：**通过**。
   - 非阻断观察并登记：`src/crossex/rebalance.ts` 将 `resolvePendingRebalance` 移入 `try` 后，若 3 次 `lookup` 超时抛出异常，`catch` 会以只读方式再做一轮 `lookup`（最多约 750ms，不重发委托、不泄漏 `pending` 或 L205 配额）。

## 验证记录

- `pnpm check`：通过（0 错误）
- `pnpm build:web`：通过（`eb8386fd` 前后组件未再改动，复用有效结果）
- `web/browser/crossex.test.mjs`：15/15 通过（1280 / 390，零横向溢出与零内联样式，含新增预设栏/自定义目录/逐仓提示/调仓卡片用例；`059735dd` 未改页面组件）
- 定向单测（`059735dd`）：`test/crossex-multi-pair.test.ts`（8/8）、`test/crossex-client.test.ts`（53/53）、`test/crossex-setup.test.ts`（8/8）、`test/crossex-refusal-contract.test.ts`（2/2）、`test/global-risk.test.ts`（29/29）、`test/rollback-preview.test.ts`、`test/crossex-execution.test.ts`、`web/test/crossex-form.test.mjs` 全部通过。
- `test/crossex-ws.test.ts`、`test/crossex-rpi.test.ts`、`test/read-token.test.ts`、`test/l205-arbiter.test.ts`、`test/exdiv-arb-*.test.ts`、`test/security-audit.test.ts`：已于 `eb8386fd` 之前全部通过（`059735dd` 未触及对应路径）。

## 未运行与待实盘核实

- 真实 Gate CrossEx 账户与交易所接口、`probes/`（未获实盘授权，按规则跳过）。
- 全仓 `pnpm test` 及 Linux 专属行为（交由主线发布 CI 执行核实）。
- 非 legacy 6 家场所（`BYBIT`/`HYPERLIQUID`/`DERIBIT`/`LIGHTER`/`ASTER`/`KRAKEN`）在 `wss://api.gateio.ws/ws/crossex/public` 的深度频道支持情况（当前保守采用动态订阅 + REST 回退）。
- Gate CrossEx `GET /crossex/accounts` `assets[]` 对 `USDC` 的真实 `price` 与手续费币种回包字段（缺失时保守 fail-closed 阻断异标的开仓与调仓）。
