# ASTER 配对双边拆单：100ms 合并流、标记价防毒流与快速追平 R3 审查记录

2026-11-30，R3（将按需盘口 WS 升级为 `@depth10@100ms` + `@markPrice@1s` 合并流并支持首帧超时/连续失败自动回退 `@depth10@500ms`；新增可开关的 `markGuard` 标记价防毒流护栏及无标记价时盘口中点软上限；允许领先侧按比例退至外部盘口后排排队；新增双通道 WS 急撤、成交后 0ms 追平/退让、紧保护态 500ms 1-tick 快撤，以及 `[500, 1500, 3000] ms` 阶梯持仓滞后退避）。基于主线 `5644c9d`（`v0.134.1`），目标版本 `v0.135.0`，回滚版本 `v0.134.1`（`sudo bash install.sh --version v0.134.1`；`aster-unwind.sqlite` 结构版本保持 `1`，仅在 JSON 载荷扩展可选字段 `config.markGuard`、`market.markPrice`、`market.markAt`，不修改主库、`config.json` 与 `secrets.json`，回退前在页面暂停并结束运行中拆单任务即可无损回退）。范围：

- **盘口流与报价/执行引擎**：`src/aster/depth-stream.ts`、`src/aster/unwind-contracts.ts`、`src/aster/unwind-store.ts`、`src/aster/unwind.ts`
- **前端表单与状态展示**：`web/src/unwind-form.ts`、`web/src/PairUnwindPanel.tsx`
- **测试与文档**：`test/aster-depth-stream.test.ts`、`test/aster-unwind-math.test.ts`、`test/aster-unwind.test.ts`、`web/test/unwind-form.test.mjs`、`docs/{aster-unwind,frontend,live-results}.md`

历经**三轮独立只读审查**（每轮新派只读 `research` 子代理，严格与作者上下文隔离，按 `docs/code-review.md` 与 `LESSONS.md` 核查）。第一轮提出 `0` 项 P0、`3` 项阻断级 P1 与 `2` 项 P2；全部修复后第二轮确认 `P0 = 0, P1 = 0`，并检出 `1` 项测试脚本条件绕过 P2 与 `1` 项文档措辞 P3；补齐修复后第三轮定向复核确认已全部闭环，最终结论为 **`P0 = 0, P1 = 0, P2 = 0, P3 = 0`**，满足合并与发布门槛。

| 轮次与级别 | 问题 | 处理 |
| --- | --- | --- |
| 第 1 轮 P1 | `refreshScene` 命中 `hasLag` 或 `transientDelayed` 返回 `{ filledOrSettled: true }` 时，`tickTask` 直接退出，导致重试当轮跳过 Step 3 盘口读取与 Step 4 Phase A 保护性撤单 | 已修：`refreshScene` 显式区分 `lagged` 标记，仅在无活动挂单或非滞后（`needSceneRecheck` / `fillSeq` 竞争）时退出；`lagged` 且仍有活动挂单时继续走 Step 3/Phase A 保护撤单，仍由 `!lastSceneReadAt.has(taskId)` 阻塞任务完成与 Step 5 发新单 |
| 第 1 轮 P1 | `shouldCancelOpenOrder` 在 `diff !== 0` 后无条件执行标记价穿越急撤，落后侧在贴/升水行情下 1-tick 有利跟价也会触发 0ms 撤单 | 已修：限定 `adverse &&` 后才执行标记价穿越急撤，有利跟价交由 `lastFillAt` / `fastRestMs` / `minRestMs` 节流 |
| 第 1 轮 P1 | `quoteContext` 用累计成交差额 `sellLong.filledQty - buyShort.filledQty` 计算 `tightAdverse`，导致带初始持仓差的 `flatten` 任务追平后永久锁死 500ms 快撤 | 已修：改为按剩余待平净差 `legRemaining(buyShort) - legRemaining(sellLong)` 与 `computeQuotes` 同口径，追平并越过 15 秒成交保护窗后退回 `minRestMs` 节流 |
| 第 1 轮 P2 | 缺少 `markGuard: false` 端到端链路、`aster-unwind.sqlite` `v0.134.1` 任务 JSON 兼容与贴水有利跟价防误撤测试 | 已修：在 `test/aster-unwind-math.test.ts` 与 `test/aster-unwind.test.ts` 补齐全部回归与兼容测试 |
| 第 1 轮 P2 | `docs/aster-unwind.md` 尚未同步本次改动与回滚版本 `v0.134.1` | 已修：完整回填 `docs/{aster-unwind,live-results,frontend}.md` |
| 第 2 轮 P2 | `test/aster-unwind.test.ts` 重试当轮 `hasLag` 保护撤单断言因前置预热消耗与 `if (buyToFill)` 被跳过，且缺少 `transientDelayed` 放行分支测试 | 已修：改为先预热双边实单并 `assert.ok(sellToProtect && buyToFill)` 强制验证同轮 Phase A `DELETE` 与 Step 5 阻塞，并新增 `transientDelayed` 独立回归用例 |
| 第 2 轮 P3 | `docs/aster-unwind.md` 标记价暂停条款漏提「领先侧」一并暂停 | 已修：更新为「暂停对应侧均衡及领先侧挂单」 |

已运行验证（源码与测试定稿后实跑通过）：

- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`，零错误）。
- `pnpm build:web`（`web/dist` 构建通过）。
- `node --test --test-reporter=spec test/aster-depth-stream.test.ts test/aster-unwind-math.test.ts test/aster-unwind.test.ts web/test/unwind-form.test.mjs web/test/api.test.mjs`（全部通过；含第三轮复核实跑 `test/aster-unwind.test.ts` 19/19 通过）。
- `node --test --test-reporter=dot test/aster.test.ts test/adl.test.ts test/positions.test.ts test/transfer.test.ts`（全部通过）。
- `git diff --check`（零空白或换行问题）。
- 浏览器替身双视口验收：在本地 `127.0.0.1:4792` 替身 ASTER（`xagusd1@depth10@100ms` + `xagusd1@markPrice@1s` 合并流）上于 `1280×800` 与 `390×844` 双视口完成「标记价防毒流」开关、预览确认弹框、挂单启动、状态卡片展示、暂停撤单、结束归档与手机端 `.table-scroll` 横向滚动验收，无 console/pageerror/CSP 报错，无整页横向溢出。

未运行与限制：

- 真实 ASTER 主网 `wss://fstream.asterdex.com/stream?streams=<symbol>@depth10@100ms/<symbol>@markPrice@1s` 长跑保活、触发回退及实盘账户成交实现价差改善待上线后按 [live-results.md](../live-results.md) 核对。
- 本机 Windows 下未运行全量 `pnpm test` 分片、`deploy/test-install.sh` 与 7 组 `platform-systemd` 验收，交由推送 `origin/main` 后的 Ubuntu GitHub Actions CI 完整执行并核实。
