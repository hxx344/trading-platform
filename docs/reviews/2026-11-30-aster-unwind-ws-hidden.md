# ASTER 配对双边拆单：WS 盘口实时推送与隐藏单选项 R3 审查记录

2026-11-30，R3（按需公开深度 WebSocket `<symbol>@depth10@500ms` 订阅、本地时效校验与 REST 自动兜底、急撤唤醒合并定时节流、Phase B/C 跳价/断线复核，以及与 `GTX` 互斥的 `HIDDEN` 隐藏限价单能力校验与去己方扣减隔离）。基于主线 `f3166fe`（`v0.131.0`），目标版本 `v0.132.0`，回滚版本 `v0.131.0`（`sudo bash install.sh --version v0.131.0`；`aster-unwind.sqlite` 保持结构版本 `1`，回退前先在页面暂停并结束运行中拆单任务、尤其 `HIDDEN` 任务即可无损回退）。范围：

- **后端与传输**：`src/aster/depth-stream.ts`（新增）、`src/aster/trading.ts`、`src/aster/unwind-contracts.ts`、`src/aster/unwind-store.ts`、`src/aster/unwind.ts`、`src/service/main.ts`
- **前端与预览**：`web/src/unwind-form.ts`、`web/src/PairUnwindPanel.tsx`
- **测试与文档**：`test/aster-depth-stream.test.ts`（新增）、`test/aster-unwind-math.test.ts`、`test/aster-unwind.test.ts`、`web/test/unwind-form.test.mjs`、`docs/{aster-unwind,frontend,live-results}.md`

历经**两轮独立只读审查**（每轮新派只读审查子代理，仅依据差异与代码核查）。第一轮发现 `0` 项 P0、`1` 项阻断级 P1、`1` 项 P2、`1` 项 P3；全部修复后由第二轮独立只读复核确认 3 项发现**均已闭环**，最终结论为 **`P0 = 0, P1 = 0, P2 = 0, P3 = 1`**（仅 1 项不阻塞的 `sending` 窗口衔接说明，详见下表），满足合并与发布门槛。

| 轮次与级别 | 问题 | 处理 |
| --- | --- | --- |
| 第 1 轮 P1 | `WS_URGENT_WAKE_COOLDOWN_MS = 250` 直接丢弃唤醒，且被 `isQuoteStillSafeForWs` 拦截共用；Phase A 撤单耗时 `< 250 ms` 期间若 WS 跳价/断线，或在 250 ms 冷却内突发连续急撤，会导致 `wake` 被吞并令 `loop()` 最长休眠 `intervalMs`（30 秒） | 已修：拆为按任务合并的单次尾随定时器 `scheduleWsWake` / `wsWakeTimers`（命中冷却窗口安排剩余 `<= 250 ms` 定时唤醒并在 `tickTask` 入口、`haltTask`、`pause`/`resume`/`cancel`、`clearTaskRuntimeState` 与停止路径确定性清理），确保绝不静默丢单或落入 `intervalMs` 长睡 |
| 第 1 轮 P2 | 缺少真实 `engine.loop()`（`intervalMs = 30_000`）下的 Phase A 跳价冷却重报、冷却内连推急撤以及 `exchangeInfo` 省略 `timeInForce` 时对 `HIDDEN` 的 fail-closed 回归测试 | 已修：在 `test/aster-unwind.test.ts` 补全对应 `engine.loop()` 双向冷却回归与缺省 `timeInForce` 拦截测试 |
| 第 1 轮 P3 | `HIDDEN` 委托若发生 `EXPIRED` / `EXPIRED_IN_MATCH`，停机 `reason`、告警文案与 `UNWIND_ORDER_STATE_LABELS.expired` 仍写死 `GTX` | 已修：后端按 `taskTimeInForce` 动态填充，前端 `expired` 标签改为 `'未入簿/已过期'` |
| 第 2 轮 P3 | 单腿 `placeOneOrder` 发送中（`sending`）若遇到 `-5022` 拒单或静默盘口下对侧急撤，重报需等下一帧 WS 或 `intervalMs`（活跃盘口通常 `<= 500 ms`），不破坏任何安全与防自成交不变式 | 登记不阻塞：保留现状，后续若在冷门合约观测到延迟再补发单后快照复核 |

已运行验证（全部于代码定稿后实跑通过）：

- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`，零错误）。
- `pnpm build:web`（`web/dist` 构建通过）。
- `node --test --test-reporter=spec test/aster-depth-stream.test.ts test/aster-unwind-math.test.ts test/aster-unwind.test.ts web/test/unwind-form.test.mjs web/test/api.test.mjs`（26 项全部通过）。
- `node --test --test-reporter=dot test/aster.test.ts test/adl.test.ts test/positions.test.ts test/transfer.test.ts`（全部通过）。
- 二轮独立只读复核复跑：`pnpm check` 与 `node --test --test-reporter=dot test/aster-unwind.test.ts test/aster-unwind-math.test.ts test/aster-depth-stream.test.ts web/test/unwind-form.test.mjs`（20 项通过）。
- 浏览器替身验收（于 `P3` 文案 `未入簿/已过期` 修改前在 `127.0.0.1:62292` 替身服务完成，`P3` 仅改 1 处状态映射字串并重跑了 `pnpm build:web` 与 `unwind-form.test.mjs`）：`1280×800` 与 `390×844` 双视口切换 `HIDDEN`、确认弹窗、`WS 实时` 展示、暂停/结束归档与手机端 `.table-scroll` 横向滚动均正常，`0` console/pageerror/CSP 报错、无整页横向溢出。

未运行与限制：

- 真实 ASTER 主网 WS `@depth10@500ms` 长跑保活及实盘 `HIDDEN` 委托费率/撮合优先级尚未在生产账户验证（待上线后按 [live-results.md](../live-results.md) 小单核对）。
- 本机 Windows 下 `test/service.test.ts` 触发目录 `fsyncSync` EPERM、`test/any-signal.test.ts` 触发路径反斜杠差异，完整全量 `test/service.test.ts`、`deploy/test-install.sh` 与 7 组 `platform-systemd` 验收交由推送 `origin/main` 后的 Ubuntu GitHub Actions CI 执行并核实。
