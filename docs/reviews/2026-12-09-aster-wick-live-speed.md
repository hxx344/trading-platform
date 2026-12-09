# R3 独立审查记录：Aster 接针实盘提速与原生改单

- **日期**：2026-12-09
- **风险等级**：R3（`AsterClient` 按 `signer` 有界并发与三车道优先级调度、Aster Futures v3 原地改单 `PUT /fapi/v3/order`、5 单批量发改单 `POST|PUT /fapi/v3/batchOrders`、整币全撤 `DELETE /fapi/v3/allOpenOrders`、SQLite `wick_orders.price_at` 增量补列、单调价格合并与平仓 WS 盘口优先）
- **回滚基线**：`v0.238.0`（`c331997c`）
- **审查提交**（变基至 `c331997c` 后对应提交号）：
  - 首轮基线：`f4cd656e`（首轮审查原提交 `8bbe9382` / `a90309ab`）
  - 首轮修复：`6bb65e52`（二轮复审原提交 `e087e3e7`）
  - 二轮收口修复：`3a91e8a3`（三轮收口复核原提交 `1562f2f5`）

## 1. 首轮高深度独立审查（基线 `8bbe9382`）

- **结论**：`需修复后复审`（P0: 2，P1: 4，P2: 4，P3: 2）
- **发现与处置**（全部在 `6bb65e52` / 原 `e087e3e7` 修复）：
  1. **`[P0-1]` `unwinder.ts` / `quoter.ts` 改单并发 WS 终态可能被降级为 `unknown` 且成功回报绕过 `reportQueues`**：已修复，`stepSchemeAMaker` 改单 `beforeSend` 抛 `AsterOrderError('not-sent')`，`catch` 识别 `VenueError('not-sent')` 且不降级已确认终态；`missing` 先 `queryOrder` 再经 `handleAsterUnwindUpdate` 收敛；改单成功回报统一经 `handleAsterUnwindUpdate` 入 `reportQueues` 串行落库且不提前写 `closedAt`；`mergeOrderMonotonic` 禁止同时间戳同成交量合成 `unknown` 降级已确认终态。
  2. **`[P0-2]` `quoter.ts` `reconcileAll` 分阶段执行间隙缺少发送前实时安全复核**：已修复，新增 `assertSafeQuotePriceBeforeSend` 在 `placeSlotInner`、`placeBatchSlots`（预过滤 + `beforeSend`）、`modifySlotInner`、`modifyBatchSlots`（预过滤 + `beforeSend`）发送前复核盘口新鲜度、T1 同侧 `momentumCool`、规划后新触发的 `btcCrash`（按 `plannedBtcCrash` 区分）及安全距离。
  3. **`[P1-1]` `quoter.ts` / `engine.ts` `allOpenOrders` 未等待终态收敛导致 `stop()` 误退 `paused` 与 `stepOnce` 每秒刷全撤**：已修复，`cancelAll` 新增 `settleAllOpenCanceledSlots`（短窗口等待 WS 终态 + 有限并发 `queryOrder` 收敛）及 `repeatCooldownMs`（`stepOnce` paused/halted 传入 `5_000`，配合每币 `ALL_OPEN_CANCEL_COOLDOWN_MS = 5_000`）。
  4. **`[P1-2]` `quoter.ts` `handleModifyFailure` 未识别父类 `VenueError('not-sent')`**：已修复，改为检查 `error instanceof VenueError && error.kind === 'not-sent'`，避免惰性 `too_far` 改单因额度耗尽或发送前中止误转 `uncertain` / 查单 / 锁槽。
  5. **`[P1-3]` `quoter.ts` `authoritativePrice` 注入 `+1ms` 偏移及 `too_far` `uncertain` 迟到 `PUT` 改价竞态**：已修复，`mergeOrderMonotonic` 改用 `incomingPriceAt >= existingPriceAt` 去掉合成 `+1ms`；`too_far` `uncertain` 查单确认仍为旧价时主动撤单，关闭 60s nonce 窗口迟到改价竞态。
  6. **`[P1-4]` 失败路径测试缺口**：已修复，在 `test/aster-wick.test.ts` 与 `test/aster.test.ts` 补齐 `btcCrash` 真撤、部分成交拒改单、`modifyBatchSlots` 混合结果、`VenueError('not-sent')`、`too_far` `uncertain` 旧价撤单、`mergeOrderMonotonic` 零偏移与防终态降级、`placeBatchSlots` 事务回滚与 503 `unknown`、P0-2 阶段间隙守卫、`allOpenOrders` 收敛 `engine.stop()` 与冷却防刷、在途 WS 撤单 L203 遥测、`Unwinder` 并发 WS 成交/503/`missing`/REST `depth` 1Hz 节流及 `resetSignerConcurrency`。
  7. **`[P2-1]` `quoter.ts` 在途 WS 撤单遗漏 L203 全链路耗时**：已修复，`observeCatchReport` 收到终态即刻记账并清空 `cancelStartedAt`，覆盖 `cancelSymbolAllOrders` 与 `cancelSlotInner` 在途（含 HTTP 异常）场景且不重复计数。
  8. **`[P2-2]` `quoter.ts` 改单 `sideNotionalAccum` 仅计新价**：已修复，改为累计 `Math.max(existingOrderNotional(), newNotional)`。
  9. **`[P2-3]` `quoter.ts` `canModifyOrderPriceOnly` 未校验 `modifyLimit` 存在**：已修复，强制要求 `this.aster.modifyLimit` 存在。
  10. **`[P2-4]` 分支基线落后与回滚基线版本**：已变基至最新 `origin/main` 并同步文档回滚基线。
  11. **`[P3-1]` `engine.ts` `waitLoopTick` 短等定时冗余与 `unwinder.ts` REST `depth` 高频唤醒未节流**：已修复，`waitMs <= FAST_WAKE_DEBOUNCE_MS` 不挂多余定时器；非强制路径增加 1s `restDepthCache`。
  12. **`[P3-2]` `aster-client.ts` / `service/aster-wick.ts` 硬编码恢复并发度 `1`**：已修复，新增 `resetSignerConcurrency(signer)` 并在 `finally` 调用。

## 2. 二轮独立增量复审（`a90309ab..e087e3e7`）

- **结论**：`通过`（P0: 0，P1: 0，P2: 1，P3: 2）；首轮 12 项全部闭环。
- **补充收口项**（全部在 `3a91e8a3` / 原 `1562f2f5` 修复）：
  1. **`[P2]` `quoter.ts` `modifyBatchSlots` 预过滤跳过的危险单 `skippedUrgent` 等 `modifyBatchLimit` 返回才急撤**：已修复，改为在发起 `modifyBatchLimit` 前立即并行启动 `skippedCancelPromise` 并在 `finally` 等待完成，并补齐并行急撤单测。
  2. **`[P3]` `quoter.ts` `handleModifyFailure` 查单确认改价生效时未同步 `anchorPrice`/`targetBps`**：已修复，确认 `queried.price === task.price` 时同步写入 `anchorPrice` 与 `targetBps`。
  3. **`[P3]` `unwinder.ts` `restDepthCache` 缺少 `at >= cached.at` 时钟回拨保护**：已修复。

## 3. 三轮轻量独立收口复核（`e087e3e7..1562f2f5`）

- **结论**：`通过`（P0: 0，P1: 0，P2: 0，P3: 0；达到 R3 合并门槛）。

## 4. 验证与未实测项

- **已运行（Windows 原生环境，未使用 WSL）**：
  - `pnpm check`（通过）
  - `node deploy/component-digests.mjs .`（OK）
  - `node --test --test-reporter=dot test/aster.test.ts test/live-aster.test.ts test/aster-unwind.test.ts test/aster-unwind-orders.test.ts`（全部通过）
  - `node --test --test-reporter=dot test/aster-wick.test.ts test/aster-wick-feeds.test.ts test/aster-wick-orders.test.ts test/aster-wick-recording.test.ts test/aster-wick-setup.test.ts`（全部通过）
- **尚未在线上实测**：
  - 真实 Aster Futures v3 对 `PUT /fapi/v3/order`、`POST|PUT /fapi/v3/batchOrders`、`DELETE /fapi/v3/allOpenOrders` 在 `GTX` 穿盘时的确切错误码与 WS `ORDER_TRADE_UPDATE` 推送表现，以及单 `signer` 4 并发在真实网关 100-nonce 滑动窗口下的 `-1022` 稳定性（已登记至 [live-results.md](../live-results.md)）。
  - 完整 Linux CI 与安装/systemd 套件（主线原子推送后由 GitHub Actions 执行）。
