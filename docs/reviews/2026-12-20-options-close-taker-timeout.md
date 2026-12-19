# 期权平仓「对手价立即成交（IOC）」与被动跟价超时原因展示 R3 审查记录

- **日期**：2026-12-20
- **风险等级**：R3（直接涉及期权实盘平仓 IOC 下单路径、`reduceOnly: true` 强约束、平仓第一档深度与 `maxNetCostUsd` 净价预检、确认弹窗对手价与允许让步联动换算，以及被动跟价超时撤单原因落盘与展示）
- **覆盖区间**：`7c3d7418..158c45c5`（`v0.332.0` 之上，含功能基线 `00f4db40` 与首审 P2 修复 `158c45c5`）
- **发布版本**：`v0.333.0`
- **回滚基线**：`v0.332.0`（`7c3d7418`）。本次零配置格式变更、零 `options.sqlite` / `options-ai.sqlite` 表结构与版本号变更；停新单并核清在途或待核对任务后，可执行 `sudo bash install.sh --version v0.332.0` 直接回退。旧版兼容读取已落盘的 `execution: 'taker'`、`kind: 'ioc'`、`reduceOnly: true` 与 `journal.message`，新前端遇旧版无 `plan.taker` 的平仓计划自动隐藏对手价复选框。

## 审查轮次与结论

| 轮次 | 范围 | 审查方式 | 结论 | 发现与处置 |
| --- | --- | --- | --- | --- |
| 第 1 轮独立只读审查 | `origin/main..00f4db40` | 高深度只读独立审查（隔离作者上下文） | **满足门槛，含 2 项 P2**（P0: 0 / P1: 0 / P2: 2 / P3: 0） | 核实平仓 IOC `reduceOnly: true`、第一档深度与 `maxNetCostUsd` 预检、跳过开仓风险模型（L084）、先买后卖/未知结果重启核对、`PlanTaker` 全入口兼容、跟价超时隔离与确认弹窗联动均正确；发现 2 项 P2，均在 `158c45c5` 同批修复 |
| 第 2 轮独立增量复审 | `00f4db40..158c45c5` | 轻量只读增量复审（新开独立审查者） | **PASS**（P0: 0 / P1: 0 / P2: 0 / P3: 0） | 逐条核验两项 P2 真闭环、失败路径测试断言真实有效、`saveOrderOutcome` 全部 7 处直接调用方无回归，无需升级深审 |

## 已关闭发现

| 级别 | 位置 | 问题与修复 | 关闭提交 |
| --- | --- | --- | --- |
| P2 | `src/options/engine.ts:1921, 2025-2029` | 开启 `marketFallback` 的开仓任务中，被动挂单跟价超时撤单写入 `entry.message` 后，若 `legWithFallback` 延迟重查读到晚到成交并推进为 `filled` 或更高的 `partial`，旧的「未成交 / 旧成交量」超时说明会残留并与新状态矛盾。已在 `saveOrderOutcome` 中支持空串清除并在无新说明且升为 `filled` 或成交量增长（且旧旁注含 `跟价超时`）时删除过期 `entry.message`（异常回滚保留 `prevEntry` 恢复）；在 `legWithFallback` 延迟重查发现晚到部分成交量增加时复用导出的 `timeoutCancelMessage` 按最新成交量刷新说明，并补充两类晚到成交单测。 | `158c45c5` |
| P2 | `src/options/orders.ts:221-225`、`test/options.test.ts:1088-1200` | `followOrder` 的 `catch` 块新增了 `amend` 撞截止时间（`DEADLINE_ERROR`）的 4 条分流、`create` 撞截止时间走 `not_submitted` 以及 `>= 1000ms` 秒级时长格式化，但首轮测试仅覆盖了 `while` 自然到期与毫秒级窗口。已在 `test/options.test.ts` 补齐 `amend` 撞截止（零成、部分成交、撤单满成、5 次重查仍未知）、`create` 发送前撞截止及 `280 秒` 秒级文案的定向失败路径单测。 | `158c45c5` |

## 关键行为取舍与安全边界

- **平仓对手价 `reduceOnly` 与风控边界**：`takerLeg` 以 `const reduceOnly = task.type === 'close'` 同时落盘 `journal.reduceOnly` 并随单发往 Bybit；`createPlan` 与 `startTask` 在 `freshSnapshot()` 后同步无 `await` 完成全腿第一档深度与 `maxNetCostUsd` 定界（L100）；平仓跳过开仓保证金与最大亏损风险模型（L084），定时开仓与无 `plan.taker` 的计划仍拒绝 `execution: 'taker'`；`src/service/options.ts` 与 `trade-request` 幂等指纹原样覆盖平仓对手价与 `maxNetCostUsd`。
- **跟价超时归因严格隔离**：`followOrder` 仅在真实到达 `deadline`（循环到期或 `amend` 发送守卫触发 `DEADLINE_ERROR`）并撤单核对至终态 `timeout_cancelled` / `partial` 且无既有错误说明时写入超时原因；到期撤单前先执行 `hooks.checkStop()`；人工停止、净价/风险超限、IOC 未满成、外部撤单、撤单瞬间满成、5 次核对仍未知、重启恢复与 `create` 未发单均不归因跟价超时；前端 `orderState` 仅对带 `跟价超时` 说明的被动零成交终态显示「超时已撤单」（`warning`）。
- **查阅的 `LESSONS.md` 条目**：`L039`、`L049`、`L054`、`L084`、`L089`、`L091`、`L092`、`L093`、`L095`、`L100`、`L110`、`L203`、`L204`、`L205`、`L208`、`L212`、`L229`。

## 验证证据

- **在 `158c45c5` 通过**：
  - `pnpm check`
  - `node --test --test-reporter=dot test/options.test.ts`
  - `node --test --test-reporter=dot test/options-taker-boundary.test.ts test/options-ai-reopen.test.ts test/options-form.test.ts`
- **在 `00f4db40` 通过并复用（`158c45c5` 未改动 `web/` 与 AI 表单前端代码）**：
  - `node --test --test-reporter=dot test/options-ai-form.test.ts web/test/options-form.test.mjs`
  - `pnpm build:web`
  - `node --test --test-reporter=dot web/browser/options-taker.test.mjs`（含 1280 / 390 视口无溢出、16px 字号与零 CSP 违例断言）
  - `node --test --test-reporter=dot web/browser/m50.test.mjs`
  - `node --test --test-reporter=dot web/browser/options-custom.test.mjs`
  - `node --test --test-reporter=dot web/browser/options-ai-multi-group.test.mjs`
- **未运行**：
  - 全仓 `pnpm test` 与 Linux 专项（交由 `v0.333.0` 主线发布 CI 执行并核实）
  - 真实 Bybit 主网账户与实盘平仓 IOC 下单（未获实盘授权，已用本地替身后端与真实引擎/路由契约测试覆盖）
