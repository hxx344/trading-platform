# CrossEx KORU 分批开仓暂停与停止收尾的多币种保证金审计

2026-12-23，R3。隔离作者上下文的高深度只读首审覆盖原基线 `30b65f73..8c3c4026`，第二轮新开隔离只读轻量增量复审覆盖 `8c3c4026..503c36bc`。合入前主线仅推进了浏览器替身测试与发版提交（`4d0a165e`、`dcda725d` / `v0.357.1`，未触及 `src/crossex/`、`docs/` 或 `test/crossex-*.test.ts`），本分支已无冲突变基至 `origin/main`（`dcda725d`），对应提交区间 `dcda725d..ada9b83c`（`c99acee7`、`ada9b83c`）。

范围涵盖 `src/crossex/open-retry.ts`、`src/crossex/rpi.ts`、`test/crossex-ws.test.ts`、[CrossEx 说明](../crossex.md#koru-分批开仓暂停与停止收尾的多币种保证金审计2026-12-23r3)与[模块索引](../module-index.md)。无数据库表结构迁移、无配置与前端改动。回滚目标为已核实正式发布且含 8 个附件的 **`v0.357.1`**（`dcda725d`）；回滚前先暂停活动任务并按原号核清在途委托、对冲与双腿持仓归属，保留账本与凭据。

## 资金和权限边界

- `openReadCheck(rt)` 严格保持仅服务 `job.status === 'running'`，不改动 `verifyReconcile`、`recoverMaker`、`readAccountAfterSettled`、`execution.ts`/`generic-exec.ts` 批前读、`rebalance.ts`、`auto-resume.ts` 与 `service.ts` 的校验边界，避免对多币种 `review` 态人工核对误启杠杆强校验或外部仓位拦截。
- 新增 `activeOpenReadCheck(rt, jobId)` 严格限定 `job?.id === jobId && (job.status === 'running' || (inBatch && (job.status === 'paused' || job.status === 'stopped'))) && splitOpenPlan(job.plan)`，显式排除 `review` 与 `completed` 状态，仅在 `executeMaker` 内通过 `batchReadCheck` 透传至 `liveAccount`、`liveAccountWithRetry`、`confirmedAccount` 与活跃撤核 `LiveDrain.readCheck`。
- `runSingleOrder` catch 块的防御 `finishOrder` 保持不传 `live`，仅用于识别活单发防御撤单并继续重抛进 `review`，不被杠杆变化阻断撤单。
- `idleTaskCurrent`、`requireHedgeRecheck`、`canRepeatIdleRead`、`canRecoverSettledOpen` 均未放宽，暂停/停止后严格禁止新增挂单、自动补读或自动续批；真实跨所保证金冲突（缺借款保证金、未覆盖负债等）、外部非零仓位与零仓异常字段仍 fail-closed 转入 `review`。

## 首审发现与增量修复

首审（`30b65f73..8c3c4026`）：**0 个 P0、0 个 P1、2 个 P2、1 个 P3**。增量提交 `503c36bc`（变基后 `ada9b83c`）全部修复，第二轮独立只读轻量复审确认 **0 个 P0、0 个 P1、0 个 P2、0 个 P3**，未引入新问题，满足 R3 合入门槛。

| 级别 | 首审问题 | 修复与复审验证 |
| --- | --- | --- |
| P2 | `wait-market` 暂停用例在 `sleepBatch`（250ms 最小重挂间隔）即被暂停唤醒，未真正进入 `priced.kind === 'wait-market'`；滞留终态单用例仅覆盖单条零成交 `CANCELLED`，未覆盖 `paused` 态遇到 `FILLED` 终态单时 `client.ts:647` 保留 `riskSnapshot` | `test/crossex-ws.test.ts` 在 `onCancel` 推进模拟时钟 300ms 跨过重挂间隔并轮询确认 `job.message` 含「等待盘口深度或价差恢复后自动重挂」后再触发暂停（并加 8s 超时保护）；滞留终态单用例参数化覆盖 `zero-cancel` 与 `filled` 两种形态，实证 `paused` 态下保留 `riskSnapshot` 并有界重读完成。 |
| P2 | `8c3c4026` 改后未在最终源码上跑完整 `test/crossex-ws.test.ts` | 在最终改动源码（`503c36bc`）上完整实跑 `test/crossex-ws.test.ts`（764/764 全通过）及 `crossex-rpi`、`crossex-open-auto-recovery`、`crossex-execution`、`crossex-client`、`crossex-auto-resume` 全部通过。 |
| P3 | `activeOpenReadCheck(rt, jobId)` 原条件 `(job.status === 'running' || inBatch)` 未显式排除 `review`/`completed` | `src/crossex/open-retry.ts` 收紧为 `(job.status === 'running' || (inBatch && (job.status === 'paused' || job.status === 'stopped')))`，导出契约自身封闭。 |

## 检查与未运行项

- Windows 原生已运行并通过：
  - `pnpm check`（含 `tsc` 与 5 项架构/契约检查，含变基后复核）
  - `pnpm lint:ts`（1273 个生产文件、562 个测试文件，0 违规，`as unknown as 15/15`，遗留 `any 1/1`）
  - `pnpm build:web`（变基后发布前核验）
  - `node --test --test-reporter=dot test/crossex-ws.test.ts`（764/764 全部通过，含本次新增及强化的暂停/停止/急停/ADL/并发对冲/滞留终态单/备用查单/盘口等待/跟踪核仓/失败路径与人工核对隔离回归）
  - `node --test --test-reporter=dot test/crossex-rpi.test.ts test/crossex-open-auto-recovery.test.ts test/crossex-execution.test.ts test/crossex-client.test.ts test/crossex-auto-resume.test.ts`（全部通过）
  - `git diff --check`（无空白/冲突问题）
- 未运行 / 待实盘核验：未连接真实交易所专户与实盘账户，真实跨所多币种账户下的暂停/停止收尾待用户升级后在实盘确认；未用 WSL，未部署服务器。全量 `pnpm test`、Linux 专项、浏览器验收与签名发布由正式推送后的主线 CI 与 `release.yml` 验收。
