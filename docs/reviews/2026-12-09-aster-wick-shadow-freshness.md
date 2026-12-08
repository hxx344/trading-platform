# R3 独立审查记录：Aster 接针影子实时行情撮合与 Binance 分层新鲜度拆分

- **日期**：2026-12-09
- **风险等级**：R3（涉及交易行情新鲜度、影子撮合状态机、实盘对冲/平仓盘口口径及实盘隔离红线）
- **回滚基线**：`v0.225.0`（`7a207467`）
- **审查提交**：
  - 首轮基线：`a90d0b66`（变基后 `00d54e51`）
  - 首轮修复：`493d70ef`（变基后 `e79d3674`）

## 1. 首轮高深度独立审查（`a90d0b66`）

- **结论**：`CHANGES_REQUESTED`（P0: 0，P1: 3，P2: 6，P3: 2）
- **实盘隔离红线确认**：`AsterPublicFeed` 无 `onOutage`/`onHaltRequired`，未接入 `wsOutageGuarded`/`enterHalted`；`live` 模式下无路径触发虚拟成交、篡改实盘委托或调用 `handleOrderUpdate`；无 SQLite 结构变更；`deploy/component-digests.mjs` 组件依赖边界干净。
- **发现与处置**：
  1. **`[P1-1]` 协议错误/看门狗零延迟重连与建连后秒断归零退避**（`src/aster-wick/aster-feed.ts`）：已修复，统一经 `meta.triggerRetry` → `scheduleRetry`（L206 `anySignal` 指数退避 `500ms → 15s`），仅在建连稳定满 10s 且收到有效业务行情后归零 `attempt`。
  2. **`[P1-2]` Binance 多分片静默掩盖与活跃态缺失墙钟校验**（`src/aster-wick/binance-feed.ts`）：已修复，多分片时向每片注入 `BTCUSDT` 活跃心跳金丝雀，每片独立记录有效 `bookTicker` 的 `lastBookMono`/`lastBookAt`，`isFresh` 与 `getFreshBook` 均补齐单调+墙钟双期限校验。
  3. **`[P1-3]` Aster 保活回包掩盖 95s 业务静音与 `@aggTrade` 放行零量**（`src/aster-wick/aster-feed.ts`）：已修复，拆分 `lastRecvMono` 与 `lastMarketMono`，95s 静音看门狗仅看业务行情，空 `result: []` 触发退避重连，`@aggTrade` 强制校验正数 `q`。
  4. **`[P2-1]` `pause`/`emergencyCancel`/`enterHalted`/连亏暂停未停 `asterFeed`**（`src/aster-wick/engine.ts`）：已修复，上述路径均停止 `asterFeed`，恢复时由 `syncPublicFeeds` 重启。
  5. **`[P2-2]` 多分片缩容与挂起重试并发触发热订阅导致旧分片复活**（`aster-feed.ts`、`binance-feed.ts`）：已修复，热订阅增加 `chunkCount === 1 && pendingRetries === 0` 门禁。
  6. **`[P2-3]` 影子本地 GTX `-5022` 拒单消耗 `maxRestRefreshPerMin`**（`src/aster-wick/quoter.ts`）：已修复，在 `reconcileAll` 扣配额前拦截影子穿盘拒单。
  7. **`[P2-4]` 热退订在途帧未丢弃、combined stream 前缀未核对、`T: 0` 覆盖 `E`**（`aster-feed.ts`、`binance-feed.ts`）：已修复。
  8. **`[P2-5]` 实盘对冲第 2/3 轮重试复用较久 WS 缓存**（`src/aster-wick/hedger.ts`）：已修复，`attempt > 1` 强制直读实时 REST `binance.quote()`。
  9. **`[P2-6]` 失败路径测试缺口与回滚基线更新**（`test/aster-wick-feeds.test.ts`、`docs/aster-wick.md`）：已补齐 8 组覆盖上述全部失败路径的测试并更新回滚基线至 `v0.225.0`。
  10. **`[P3-1]` NTP 倒拨容错与 `[P3-2]` 文档影响面/未实测项说明**：已修复。

## 2. 二轮独立增量复审（`a90d0b66..493d70ef`）

- **结论**：`PASS`（P0: 0，P1: 0，P2: 0，P3: 0）
- **核验结果**：首轮全部 10 项（P1×3、P2×6、P3×2）均已逐条核对闭环，未引入新缺陷或回归。

## 3. 验证与未实测项

- **已运行（Windows 原生环境，未使用 WSL）**：
  - `pnpm check`（通过）
  - `node --test --test-reporter=dot test/aster-wick-feeds.test.ts`（8/8 通过）
  - `node --test --test-reporter=dot test/aster-wick.test.ts test/aster-wick-orders.test.ts test/aster-wick-setup.test.ts test/any-signal.test.ts`（全部通过）
  - `node --test --test-reporter=dot --test-isolation=none test/executor-modules.test.ts`（通过）
  - `node deploy/component-digests.mjs .`（组件依赖边界通过）
- **尚未在线上实测**：
  - 生产环境真实 Aster 公开 WS `@aggTrade` 的 `m`/`a` 字段、`data.st !== 1` 过滤及长期连接稳定性，需在服务器升级后通过影子观测日志核实。
  - 完整 Linux CI 与安装/systemd 套件（主线原子推送后由 GitHub Actions 执行）。
