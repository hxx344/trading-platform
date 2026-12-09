# R2 独立审查记录：Aster 接针影子模式自动实盘录制与影子平仓委托补记

- **日期**：2026-12-09
- **风险等级**：R2（新增独立录制库与后台 Worker 线程，仅影子模式启用；另修复影子平仓委托与对冲补记，不触碰实盘下单与交易主库结构）
- **回滚基线**：`v0.233.0`（`c369c469`）
- **审查提交**：
  - 首轮基线：`5a708227`
  - 首轮修复：`438b1dcc`

## 1. 首轮高深度独立审查（`origin/main..5a708227`）

- **结论**：`CHANGES_REQUESTED`（P0: 0，P1: 3，P2: 5，P3: 1）
- **实盘隔离红线确认**：`engine.ts` 全路径仅在 `status === 'shadow' && mode === 'shadow'` 开启和写入录制；`live` 模式下绝不建库、不启 Worker、不改变实盘挂单/对冲/平仓行为；Worker 以 `env: {}` 启动且设 `maxOldGenerationSizeMb: 192`；静态核查零跨组件依赖（无 `src/varlighter/*` 引入）；前端零内联样式满足 CSP；新增 `/api/aster-wick/recording/*` 接口严格执行会话鉴权（只读令牌返回 `403 read_token_forbidden`）。
- **发现与处置**：
  1. **`[P1-1]` 录制库撞上 8 GiB 上限后因未缩容导致满容恢复死锁**（`src/aster-wick/recording-store.ts`）：已修复，建库启用 `PRAGMA auto_vacuum = INCREMENTAL`，改按真实在用页字节 `Math.max(0, page_count - freelist_count) * page_size + walFileBytes(file)` 评估有效体积，`maintain()` 清理后执行有界 `PRAGMA incremental_vacuum(2000)` 与 `PRAGMA wal_checkpoint(TRUNCATE)`（异常回退 `PASSIVE`）。
  2. **`[P1-2]` WS 断流 >60s 与退订币种后 `emitKeyframes` 伪造旧盘口并吞掉 L214 断档**（`src/aster-wick/recorder.ts`、`src/aster-wick/engine.ts`）：已修复，新增 `syncSymbols(activeSymbols)` 在 `syncPublicFeeds` / `refreshUniverse` 清理退订币种缓存并补标 gap，`emitKeyframes` 跳过 `bookGapNeeded.has(legKey)`，等待真实恢复行情触发 `gapBefore: true`。
  3. **`[P1-3]` 在途批次失败或 Worker 失联时未回标已缓冲首行 L214 断档**（`src/aster-wick/recorder.ts`）：已修复，新增 `markBookGapAfterLoss` / `markTradeGapAfterLoss`，在 `postPendingBatch(!posted)`、`handleAck(!ok)`、`handleLost` 时优先给 `pendingBooks`/`pendingTrades` 中该腿第一条缓冲记录直接置 `gapBefore = true`，无缓冲行再落入 `bookGapNeeded`/`tradeGapNeeded`。
  4. **`[P2-1]` `maintain()` 依赖内存 `symbolIds` 缓存导致回滚后停滞清理**（`src/aster-wick/recording-store.ts`）：已修复，`maintain()` 直接查询 `stmts.listSyms.all()` 并回填 `symbolIds`。
  5. **`[P2-2]` 导出 `from`/`to` 乘 1000 越界与 `scans` N+1 / 大 limit**（`src/aster-wick/recording-store.ts`、`web/src/aster-wick-form.ts`、`web/src/AsterWickPage.tsx`）：已修复，约束 `EXPORT_MAX_TS_MS`、`EXPORT_SCANS_MAX_LIMIT = 200`，`scans` 子项改为单次 `WHERE scan_id IN (...)` 批量查询，前端分页参数同步对齐 `200`。
  6. **`[P2-3]` 生命周期代次、`stop()` 提前返回、崩溃遗留会话与 `stopSinkInternal` 清理**（`src/aster-wick/recorder.ts`、`src/aster-wick/recording-store.ts`、`src/aster-wick/engine.ts`）：已修复，引入 `transitionEpoch` 取消过期启动、`openSink` 异常回滚、`stopSinkInternal` 超时后仍发 `end` 批次并清空全部缓存、`full=true` 仍落盘极小 session 元数据并在 `op='start'` 自动将历史 `ended_at IS NULL` 会话收尾为 `interrupted`、`engine.ts` `stop()` 提前返回分支补调 `endSession('stop')`。
  7. **`[P2-4]` 影子平仓异常重入可能重复插单**（`src/aster-wick/unwinder.ts`）：已修复，事务内先计算 `remAster` / `remBin`，仅对 `> 0` 余量写 unwind 委托与对冲行并用 `accrueFill` 累加，均为 0 时直接交由 `checkAndFinalizeClosed` 收敛。
  8. **`[P2-5]` Worker `execArgv: []` / `worker === w` 守卫、`openReadOnlyIfExists` 失败关句柄与失败路径回归测试**（`src/aster-wick/recorder.ts`、`src/aster-wick/recording-store.ts`、`test/aster-wick-recording.test.ts`）：已修复，补齐 5 组失败路径回归测试。
  9. **`[P3-1]` 新会话未重置「本会话写入」计数**（`src/aster-wick/recorder.ts`）：已修复，`startSession` 开启新会话时重置 `written` 与 `dropped`。

## 2. 二轮独立增量复审（`5a708227..438b1dcc`）

- **结论**：`PASS`（P0: 0，P1: 0，P2: 0，P3: 1）
- **核验结果**：首轮全部 9 项问题逐条核对闭环，`accrueFill` 与 `pnlForPosition`/`order-detail.ts` 口径一致，前后端 `scans` 导出上限对齐，实盘隔离红线无回归。
- **非阻塞 P3 备忘**：`recorder.ts` `syncSymbols` 清理 `lastNoisyEventAt` 时按首段截断拿到的是 `kind` 而非 `symbol`，仅在每 5 分钟选币扫描时重置一次 10s 噪声事件节流，不影响数据正确性，留待后续顺手微调。

## 3. 验证与未实测项

- **已运行（Windows 原生环境，未使用 WSL）**：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - `node deploy/component-digests.mjs .`（组件依赖边界通过，OK）
  - `node --test --test-reporter=dot test/aster-wick-recording.test.ts test/aster-wick.test.ts test/aster-wick-orders.test.ts test/aster-wick-feeds.test.ts test/aster-wick-setup.test.ts`（全部通过，含 12 组录制与影子平仓专项测试）
  - 替身后端浏览器验收（`1280×800` 与 `390×844`，0 控制台/页面/CSP/4xx/5xx 报错，验证 Worker 实时落盘、24h 事件 JSONL 导出、设置页校验与持久化、窄屏无横向溢出；注：浏览器验收在首轮基线 `5a708227` 上执行，`438b1dcc` 仅调整 `scans` 导出分页 limit 为 200 并已重跑 `pnpm build:web` 与后端单测）
- **尚未在线上实测**：
  - 生产环境真实 Aster / Binance 长期运行下的录制磁盘增长速率、60s 保留期回收与 Worker 内存占用。
  - 完整 Linux CI 与安装/systemd 套件（主线原子推送后由 GitHub Actions 执行）。
