# ASTER 配对双边拆单：限流放大、微抖动高频撤挂与默认额度修复 R3 审查记录

2026-11-30，R3（修复 0 成交撤单/过期误触发 12 权重 `refreshScene` 与阻塞同轮补挂、WS/Phase A 对侧理论价假冲突与 1-tick 微抖动高频撤挂、成交后持仓滞后与额度/限流退避缺失，以及未显式配置 `budget.limitPerMinute` 时的默认进程权重下限由 `600` 提至 `1200`）。基于主线 `bd7ee24`（`v0.133.0`），目标版本 `v0.134.0`，回滚版本 `v0.133.0`（`sudo bash install.sh --version v0.133.0`；`aster-unwind.sqlite` 结构版本保持 `1`，不修改 `config.json` 与 `secrets.json` 格式，回退前在页面暂停并结束运行中拆单任务、确认交易所已无 `unw-*` 挂单即可无损回退）。范围：

- **报价与引擎**：`src/aster/unwind-contracts.ts`、`src/aster/unwind.ts`
- **服务配置**：`src/service/config.ts`
- **测试与文档**：`test/aster-unwind-math.test.ts`、`test/aster-unwind.test.ts`、`test/service.test.ts`、`docs/{aster-unwind,plan}.md`

历经**三轮独立只读审查**（每轮新开只读 `research` 子代理，仅依据差异、源码与 `docs/code-review.md`、`LESSONS.md` 核查）。第一轮提出 `0` 项 P0、`1` 项阻断级 P1、`3` 项 P2、`1` 项 P3；全部修复并补测后，第二轮确认 P1 与主要 P2/P3 已闭环，并新检出 `1` 项 `-2013` 异步并发竞态 P2；修复并补充对应负例测试后，第三轮定向复核确认已完全闭环，最终结论为 **`P0 = 0, P1 = 0, P2 = 0, P3 = 0`**，满足合并与发布门槛。

| 轮次与级别 | 问题 | 处理 |
| --- | --- | --- |
| 第 1 轮 P1 | 3 秒持仓/挂单滞后退避 `sceneRetryAfter` 不仅跳过了 `refreshScene`，还一并阻断了 WS 急撤唤醒与 `tickTask` Step 4 Phase A 对存活挂单的保护性撤单 | 已修：放开有活动挂单在场时的 `shouldUrgentWake` 与 Step 3/4 Phase A 保护性撤单，Phase A 增加 `canPlaceThisRound = lastSceneReadAt.has(taskId)` 门控理论价比较，Step 5 入口再次校验 `lastSceneReadAt.has(taskId)` 禁止提前发新单，同步回填 `docs/aster-unwind.md` |
| 第 1 轮 P2 | `-2011` 转 `settleOneOrder` 期间若 WS 0 成交抢先结清，因 `inFlightCancels` 抑制唤醒且 `settleOneOrder` 返回 `settledNow: false`，导致中断同轮补挂并休眠 `intervalMs` | 已修：`settleOneOrder`（含 `report !== null` 与 `checkGoneAndConsistent`）及 `cancelOneOrder` `'missing'` 返回前均回查库内最新 `settled` 与累计成交量 |
| 第 1 轮 P2 | `isBudgetOrRateLimitError` 遗漏 `HTTP 403` 网关冷却，且 `placeOneOrder` / `cancelOneOrder` 内部吞掉额度/限流错误未进入 5 秒 `rateLimitUntil` 退避，撤单限流还误耗 `MAX_CANCEL_ATTEMPTS` | 已修：`isBudgetOrRateLimitError` 补全 `HTTP (?:403|418|429)`（符合 L093）；下单命中 `not-sent` 或限流先落盘再抛出触发 5 秒退避；撤单命中限流与 `not-sent` 共享 `cancelNotSentSince` 60 秒有界停机上限、不消耗 `MAX_CANCEL_ATTEMPTS` |
| 第 1 轮 P2 | 回归测试缺少上述保护撤单、`-2011` 转查竞态、`HTTP 403/429` 退避及 `loop()` `nextWaitMs()` 定时调度覆盖 | 已修：在 `test/aster-unwind.test.ts` 补齐全部 4 组异步竞态、限流退避与 `nextWaitMs()`/`resume`/`cancel` 回归用例 |
| 第 1 轮 P3 | `subscribeOrders` 中 `else if (expiredNow)` 分支因 `'expired'` 已在 `TERMINAL_UNWIND_ORDERS` 而不可达 | 已修：移除冗余 `else if (expiredNow)` 分支 |
| 第 2 轮 P2 | `settleOneOrder` 在 `queryOrder` 返回 `-2013` 后、`stillOpen` 返回前及 `windowAge >= 120s` / `nextQueries >= 5` 事务外 `haltTask` 仍未受 `!cur.settled` 门控，并发 WS 结清时可能误停机或发冗余读取 | 已修：在 `-2013` 入口、`openOrdersFor` 返回后与同步事务内均复核 `cur.settled`，用 `shouldHalt` 门控 `haltTask` 并返回 `{ settledNow: true, ... }`，同时补充第 5 次 `-2013` + 滞后 `openOrdersFor` + 并发 WS 结清负例回归 |

已运行验证（代码全部定稿后实跑通过）：

- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`，零错误）。
- `node --test --test-reporter=spec test/aster-unwind-math.test.ts test/aster-unwind.test.ts test/aster-depth-stream.test.ts`（24 项全部通过）。
- `node --test --test-reporter=dot test/aster.test.ts test/adl.test.ts`（通过）。
- `node --test --test-reporter=dot test/positions.test.ts test/transfer.test.ts`（通过）。
- `node --test --test-reporter=spec --test-name-pattern="服务配置" test/service.test.ts`（通过；另在源码第 1 版定稿后完整运行 `test/service.test.ts`，18/21 通过，仅 3 项 Windows 目录 `fsyncSync` EPERM 限制）。
- `git diff --check`（通过，无空白或换行污染）。

未运行与限制：

- 真实 ASTER 账户大内缩或窄点差实盘长跑下的撤挂频率与权重消耗表现待上线后观察。
- 本机 Windows 下 `test/service.test.ts` 的 3 项目录 `fsyncSync` EPERM 用例、完整单元测试分片、`deploy/test-install.sh` 与 7 组 `platform-systemd` 验收交由推送 `origin/main` 后的 Ubuntu GitHub Actions CI 完整覆验并核实。
