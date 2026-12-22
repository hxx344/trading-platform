# CrossEx ADL 高韧性自适应拆批与超短自动恢复

2026-12-23，R3。隔离作者上下文的高深度只读首审覆盖 `origin/main..40ab8de6`（基线 `v0.356.0` / `bd3df87f`），第二轮新开隔离只读增量复审仅核查 `40ab8de6..1083f860`、直接改动函数、共享契约调用方和对应失败路径测试。

范围涵盖 `src/crossex/{adl,rebalance,service,types}.ts`、`web/src/crossex/{CrossExAccount.tsx,CrossExRebalanceCard.tsx,crossex-form.ts,crossex.css,use-crossex.ts}`、`test/crossex-execution.test.ts`、`web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs`、[CrossEx 说明](../crossex.md#高韧性自适应拆批与超短自动恢复改造2026-12-23r3回滚-v03560)与[模块索引](../module-index.md)。无数据库表结构迁移，新增账本与视图字段全部可选并向后兼容 `v0.356.0`。回滚目标为已核实正式发布且含 8 个附件的 **`v0.356.0`**（`bd3df87f`）；回滚前先关闭 ADL 自动保护并核清待核原号与残腿，保留配置和账本。

## 资金和权限边界

- 仍严格仅响应授权后（`event.created > arm.since`）新发生的已核实 ADL 事件，绝不从持仓变化推断 ADL。
- `client.ts` 市价单校验与禁查无归档规则保持不变：严格 `reduceOnly: true`、`orderType: 'MARKET'`、`tif: 'IOC'`、`price: ''`，缺有效正数 `maxMarket`、非交易场所、同步/异步 `RISK_CHECK_MARKET_FORBIDDEN` 及一般 fatal 拒单均 fail-closed 停批撤权，绝不回落限价单。
- 每批发单前原子落盘意图与确定性订单号 `cx-reb-adl-<uuid>`；超时/5xx/回执未知绝不盲目重发，仅按原号快查核清并保留市价单禁查无归档与 120s 冲突外部全平交接。`preSendRetry` 严格确认 `!evidenceSeen && !orderId && !positive && !conflict`。
- `softInterruptAdl` 仅在同侧可合并的 `checking`/`pending` 活跃保护内使用；首笔 ADL、双侧 ADL、同号异量、急停及监测缺页均调用 `interruptAdl` 递增 `adlFence`/`killFence`。
- 所有重试/恢复均受 6 维独立预算与时间/批数硬顶约束（`90s`/`180s`/`240s`/`360s`、`30` 批、`25,000 USD`/批、`10` 笔合并、`6` 次零成交、`8` 次部成、`12` 次 L054 滞后、`20` 次瞬时抖动/`pending` 快查、`40` 次总恢复、`30s` / `2` 次短时重启）。

## 首审发现与增量修复

首审 `origin/main..40ab8de6`：**0 个 P0、3 个 P1、6 个 P2、1 组 P3**。增量提交 `1083f860` 逐条修复，第二轮只读增量复审确认全部闭环、**0 个 P0、0 个 P1、0 个 P2**，无需升级深审，满足合入门槛。

| 级别 | 首审问题 | `1083f860` 修复与验证 |
| --- | --- | --- |
| P1 | 异步 `lookup()` 返回非 `RISK_CHECK_MARKET_FORBIDDEN` fatal 拒单或未知原因 `FAIL`/`REJECT` 被误当零成交重试 | `rebalance.ts` `finalizePendingDraft` 引入 `isFatalOrderRejection(order.rejection)` 与零成交无原因 `FAIL`/`REJECT` 硬停（排除 `NON_FATAL_REJECTION`），清恢复元数据并删 `arm`。用例：`async-reduce-only`、`async-fail-empty`。 |
| P1 | `disarmAdl` 在 `pending` 态未清 `phase`/`nextRetryAt`/`lastRetryReason` 且无 `stopReason` 未更新恢复文案；`CrossExAccount.tsx` 未检查 `a.enabled` | `adl.ts` `disarmAdl` 无条件清恢复元数据并在无既有 `stopReason` 时更新文案；`CrossExAccount.tsx` 收紧 `recovering = a.enabled && ...`。用例：`pending-disarm-disable`、`pending-disarm-kill`。 |
| P1 | 首批 `preSendRetry` 后合并 `e2` 覆盖 `initialHitPrior` 基准（及批末在途同侧 ADL 到达误走旧 `post` 校验） | `adl.ts` 改为按 `hasBaseline`（`initialHitPrior && initialTargetHeld && batchStartedAt !== undefined`）守恒基准，批末 `queuedEvents` 非空时直接 `continue` 走完整合并 + L054 双读。用例：`presend-merge-baseline`。 |
| P2 | 同侧合并后 `incident.requested` 未刷新 | `adl.ts` `mustCommitMergeOrPost` 在 `unappliedDelta.gt(0)` 时删除旧 `requested` 触发重算。用例：`same-side-merge-pending`、`presend-merge-baseline`、`symmetric-target-lag`。 |
| P2 | `postCheckRequired` + `queuedEvents` 仅容忍受击腿滞后、不容忍对侧腿滞后 | `adl.ts` 对称补齐 `targetLagOk`（回退目标腿至 `lastBatchBaseOwned`、保留受击腿合并后归属）。用例：`symmetric-target-lag`。 |
| P2 | 后台快查未同步 `retryCount`/`maxRetries`，结清回 `checking` 未清旧 `nextRetryAt`/`lastRetryReason`；`await` 后复用旧 `isAdlArmed` | `service.ts` 同步快查计数并在 `await` 后重读 `arm`；`rebalance.ts` 结清回 `checking` 时清理旧退避元数据。 |
| P2 | 子维度上限判断 `>` 与文案「达上限（N 次）」差 1 | `adl.ts` 统一为 `>=`。用例：`zero-fill-exhaust`（`2 + 6`）、`partial-exhaust`（`2 + 8`）。 |
| P2 | 待核卡片按钮文案「核对调仓委托」未提示会撤销 `adl.arm` | `CrossExRebalanceCard.tsx` 在 `cx-reb-adl-*` 且 `state.adl?.enabled && !reb.pending.conflict` 时改为「手动核清并停续减」。 |
| P2 | 缺少旧版账本兼容、重启时钟回退与非市价 `pending` 回归用例 | `test/crossex-execution.test.ts` 补齐 `legacy-v0356-restart`、`restart-clock-rollback`、`restart-nonmarket-pending`。 |
| P3 | 死枚举 `'pre-send-limit'`、`mergeSeen` `slice(-0)`、`withinMergeBudget` 时间窗、合并告警合计、`evaluateAdlRestart` 市价只减校验、注释/文档同步 | 已全部清理并核对全仓 `pre-send-limit` 0 命中。 |

### 复审非阻塞观察（保留记录）

- `src/crossex/rebalance.ts:913`：`pending` 结清回 `checking` 时回写了 `retryCount = rec.totalRecoveries`，但未同步将 `maxRetries` 从后台快查的 `20` 刷回 `40`（`syncIncidentRecovery` 随后立即修正，仅过渡瞬态可能显示 `x / 20`）。
- `src/crossex/adl.ts:547,556,559`：`lagStreak`/`transientStreak` 先自增再判 `>= 12`/`>= 20`，偏保守（实际放行 11/19 次重试），无资金风险。

## 检查与未运行项

- Windows 原生已运行并通过：
  - `pnpm check`（含 `tsc` 与 5 项架构/契约检查）
  - `pnpm lint:ts`（1273 个生产文件、562 个测试文件，0 违规，`as unknown as 15/15`，遗留 `any 1/1`）
  - `pnpm build:web`（Vite 构建通过）
  - `node --test --test-reporter=dot --test-name-pattern=ADL test/crossex-execution.test.ts test/crossex-client.test.ts test/crossex-ws.test.ts`（21 通过）
  - `node --test --test-reporter=dot test/crossex-execution.test.ts`（`40ab8de6` 前序 112/112 通过；`1083f860` 复跑全部 21 项 ADL 专项通过）
  - `node --test --test-reporter=dot test/crossex-client.test.ts test/crossex-r3-hardening.test.ts test/crossex-refusal-contract.test.ts`（`40ab8de6` 前序通过，`1083f860` 未改这些文件）
  - `node --test --test-reporter=dot web/test/crossex-form.test.mjs web/test/crossex-write.test.mjs`（通过）
  - `node --test --test-name-pattern="ADL|自动调仓规则折叠态" web/browser/crossex.test.mjs`（2 通过，1280 / 390，含恢复中徽标与硬停徽标，零内联样式，无横向溢出）
  - `git diff --check`（无空白/冲突问题）
- 未运行 / 待实盘核验：未连接真实交易所专户、未发真实委托或通知；除 `BINANCE` 外其他支持场所（`GATE`/`OKX`/`BYBIT`/`HYPERLIQUID`）对 `MARKET + IOC + reduce_only` 的真实回包与 `RISK_CHECK_MARKET_FORBIDDEN` 载体待授权实盘核验。未用 WSL，未部署服务器。全量 `pnpm test`、Linux 专项与签名由正式推送后的主线 CI 与 `release.yml` 验收。
