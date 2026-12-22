# CrossEx ADL 拆批市价只减保护

2026-12-22，R3。隔离作者上下文的只读首审覆盖 `origin/main..d0e97b0c`（基线 `v0.355.4` / `46c87bf4`），独立只读复审仅核查增量 `d0e97b0c..3065dbbc`、直接调用方和对应失败路径测试。

范围涵盖 `src/crossex/{adl,client,rebalance,types}.ts`、`web/src/crossex/{CrossExAccount.tsx,CrossExRebalanceCard.tsx,crossex-form.ts,use-crossex.ts}`、`test/crossex-{client,execution}.test.ts`、`web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs`、[CrossEx 说明](../crossex.md#拆批市价只减改造2026-12-22r3回滚-v03554)与[模块索引](../module-index.md)。无数据库表结构迁移，新增账本与视图字段全部可选向后兼容。回滚目标为已核实有正式附件的 **`v0.355.4`**（`46c87bf4`）；回滚前先关闭 ADL 自动保护并核清待核原号与残腿，保留配置和账本。

## 资金和权限边界

- `cx-reb-adl-<uuid>` 严格限定 `isTradingVenue`、`orderType: 'MARKET'`、`tif: 'IOC'`、`reduceOnly: true`、`price: ''`，且畸形 `cx-reb-adl-*` 前缀在 `validIntent` 入口统一拦截，防止落入普通 `cx-reb-*` 限价分支。普通调仓限价 IOC 与 `BINANCE` `iocBatch` 市价对冲保持不变。
- `proveMissing` 与 `rebalanceAbsentAfter` 对市价单一律禁止查无归档；保留冲突满 120 秒后外部全平交接并清理 `currentBatchQty` 与 `arm`。
- 合约缺有效正数 `maxMarket`、非交易场所、同步或异步 `RISK_CHECK_MARKET_FORBIDDEN` 及其他 fatal 拒单均按 fail-closed 停批撤权转人工，绝不回落限价单。
- 复用专户同 UID 锁、唯一写者、`batchAdlFence`/`adlFence` 中断代次、L205 `checkClose` 与重启自动撤权。每批成交并经原号和 L054 双读（含单调时间下界）核清后再算剩余缺口；`ready(s, continuingAdl)` 在第 2 批起放行整腿抹零和部分减仓，仍严格禁第三合约、反向和双零仓。重启后只按原号核清在途批，绝不自动续发下一批。

## 首审发现与增量修复

首审 `origin/main..d0e97b0c`：**0 个 P0、0 个 P1、5 个 P2、6 个 P3**。增量提交 `3065dbbc` 逐条修复，第二轮只读增量复审确认全部闭环、无新增 P0/P1/P2，无需升级深审。

| 级别 | 首审问题 | `3065dbbc` 修复与验证 |
| --- | --- | --- |
| P2 | 并发新 ADL、急停或复核失败时 `finalizePendingDraft` 覆写「又发现 ADL」或滞留「正在复核双腿实仓」 | `rebalance.ts` 保留并发 ADL 文案并按 `adl.arm` 收敛停批原因；`adl.ts` `execute()` 在 `review && !stopReason` 时兜底清理 `arm`/`currentBatchQty` 并补 `stopReason`。用例：`second-adl`、`open-order`、`replace`、`kill`、`post-check-fail`。 |
| P2 | `beforeSubmit` 抛 `AdlStopError` 被包装成无 `code` `OrderRejected`，丢失真实熔断原因 | `adl.ts` 用 `preSendStop` 局部变量捕获临发拦截并回填 `stopReason` 与提示。用例：`before-send-spread`。 |
| P2 | 异步 `REJECT` 带 `RISK_CHECK_MARKET_FORBIDDEN` 被误归为 `partial` | `rebalance.ts` 先判 `order.rejectionCode === 'RISK_CHECK_MARKET_FORBIDDEN'`，置 `unsupported` 并标明未回落限价。用例：`async-reject-forbidden`。 |
| P2 | 畸形 `cx-reb-adl-*` 前缀可能落入 `isRebalanceOrderText` 放行限价 | `client.ts` `validIntent` 改为按 `intent.text.startsWith('cx-reb-adl-')` 统一拦截。用例：`test/crossex-client.test.ts` 畸形 `LIMIT`/`IOC`、非交易场所及 HTTP 400 夹带 `order_id`。 |
| P2 | 失败路径测试缺口（零成交、异步拒单、临发突变、第 2 批 lag、`post` 失败、交接清理、端到端防碎、非 USDT 缺汇率等） | 在 `test/crossex-client.test.ts`、`test/crossex-execution.test.ts` 补齐全部对应断言并实跑通过。 |
| P3 | 交接/查无未删 `currentBatchQty`、BUY 名义上限未计 `+50 bp` 扫单余量、`requested` 首批预估说明、`observe()` 硬编码 `60_000`、过渡期文案与 `adlStopReasonLabel` 断言不全 | 已全部同步修复：`rebalance.ts`、`adl.ts`、`docs/crossex.md`、`CrossExRebalanceCard.tsx`（`'ADL 保护单待核对：'`）、`web/test/crossex-form.test.mjs`（全部 16 项断言）。 |

### 复审非阻塞观察（保留记录）

- `test/crossex-execution.test.ts` 的 `second-adl` 未显式断言 `stopReason === 'conflict'`（代码已保证）；`handoff-conflict` 未在交接前显式断言 `currentBatchQty === '10'`；`batch2-lag-no-retry` 注入 `nr.v - 500` 实际命中 `updated < previous.updated` 冲突路径（与第 1 批 `post` 更新下界后的真实情况一致，仍证明第 2 批不重试并撤权）。
- 若极罕见同时出现 `RISK_CHECK_MARKET_FORBIDDEN` 与并发新 ADL，优先展示禁用市价单文案（`observe()` 已单独告警）。
- `verifyMissingRebalance` 未顺手删 `s.adl.arm`，但市价单不可查无归档且 `arm` 在发送异常或重启时已清除。

## 检查与未运行项

- Windows 原生已运行并通过：
  - `pnpm check`（含 `tsc` 与 5 项架构/契约检查）
  - `pnpm lint:ts`（修复前 `d0e97b0c..3065dbbc` 主体：1273 个生产文件、562 个测试文件，0 违规；末次仅调整 2 行测试类型/断言，未新增 `as`/`any`）
  - `pnpm build:web`（Vite 构建通过）
  - `node --test --test-reporter=dot --test-name-pattern=ADL test/crossex-execution.test.ts test/crossex-client.test.ts test/crossex-ws.test.ts`（19 通过）
  - `node --test --test-reporter=dot test/crossex-client.test.ts test/crossex-r3-hardening.test.ts test/crossex-refusal-contract.test.ts`（修复前 `d0e97b0c` 通过）
  - `node --test --test-reporter=dot test/crossex-execution.test.ts`（`d0e97b0c` 前序跑通 110/111 项，唯一失败的 `currentBatchQty` 修复后已随 ADL 专项重验通过）
  - `node --test --test-reporter=dot web/test/crossex-form.test.mjs web/test/crossex-write.test.mjs`（通过）
  - `node --test --test-name-pattern="ADL|自动调仓规则折叠态" web/browser/crossex.test.mjs`（2 通过，1280 / 390，零内联样式，无横向溢出）
  - `git diff --check`（无空白/冲突问题）
- 未运行 / 待实盘核验：未连接真实交易所专户、未发真实委托或通知；除 `BINANCE` 外其他支持场所（`GATE`/`OKX`/`BYBIT`/`HYPERLIQUID`）对 `MARKET + IOC + reduce_only` 的真实回包、参考价回显与 `RISK_CHECK_MARKET_FORBIDDEN` 载体待授权实盘核验。未用 WSL，未部署服务器。全量 `pnpm test`、Linux 专项与签名由正式推送后的主线 CI 与发布工作流验收。
