# 2026-12-11 CEX 接针 Bitget 深度扫描限速与 429 退避 R2 审查（v0.265.2）

- **风险定级**：R2（选币只读盘口深度探测限速与 429 重试，不涉及资金执行、凭据鉴权与数据库结构）
- **起因**：Bitget `/api/v2/mix/market/merge-depth` 单 IP 限频为 20 req/s（与同机其他模块共享），原先 `scanner.ts` 以 4 并发无间隔连续请求最多 140 个候选标的且遇 429 零重试直接排除，导致大面积 Bitget 候选币因 `HTTP 429` 掉出候选池。
- **改动**：`src/cex-wick/scanner.ts` 新增场馆级探测策略 `VENUE_DEPTH_PROBE_POLICY`（Bitget 2 并发、110ms 最小发车间隔、最多 3 次指数退避重试；Gate 4 并发、最多 2 次退避重试）与基于单调时钟的共享节流/冷却器 `DepthRequestPacer`；`web/src/CexWickPage.tsx` 将 `/api/cex-wick/start` 写请求超时提高至 45s；`test/cex-wick-venues.test.ts` 补齐限速、共享冷却、局部取消、重试耗尽与中止单测。
- **设计/实现文档**：[cex-wick.md](../cex-wick.md) 第 7 节《选币深度探测限速与 429 退避》
- **回滚版本**：`v0.265.1`（无库结构或配置格式变化，可直接回退）

## 第一轮独立审查

由隔离只读审查子代理（`Research / flash`）按 D1–D7 审查：P0 = 0，P1 = 1，P2 = 2。

| 级别 | 位置 | 问题与处置 |
| --- | --- | --- |
| P1 | `src/cex-wick/scanner.ts` `runPool` / `scan()` | 外部 `signal` 中止时 `catch` 吞掉 `AbortError` 会将标的误记入 `excluded` 并返回残缺快照污染 `this.universe`。已修复：`catch` 中先判 `if (signal.aborted) throw error;`，并在 `runPool` 与 `perVenueResults` 后调用 `signal.throwIfAborted()`；单测同步改为 `assert.rejects`。 |
| P2 | `src/cex-wick/scanner.ts` `probeCatchDepth` | `fetchBinDepth` 先失败时同标的 `probeCatchDepth` 仍在后台退避重试。已修复：为每个标的创建局部 `candCtrl` 并合成 `anySignal([signal, candCtrl.signal])`，`finally` 中 `candCtrl.abort()` 立即收敛且按 L206 摘除监听。 |
| P2 | `test/cex-wick-venues.test.ts` | 共享 429 冷却窗断言不足以阻止并发 worker 在冷却期内抢发。已修复：补充 `[10000, 10600)` 冷却期内零调用断言与同标的 Binance 失败局部取消测试。 |

## 第二轮只读增量复审

由新开独立只读复审子代理（`Research / flash`）核验：P0 = 0，P1 = 0，P2 = 0，上一轮 3 项意见均已闭环，无新引入问题。

## 验证证据

- `pnpm check`（通过）
- `pnpm build:web`（通过）
- `node --test --test-reporter=dot test/cex-wick-venues.test.ts test/cex-wick.test.ts`（19/19 通过）
- `node --test --test-reporter=dot web/browser/cex-wick.test.mjs`（4/4 通过）
- 未运行：真实 Bitget 线上 140 标的压测（限频效果待部署 `v0.265.2` 后在服务器复核）
