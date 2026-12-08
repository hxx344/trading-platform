# 代码审查记录：方案 A 四服务深度内存治理与运行护栏

- **日期**：2026-12-09
- **风险等级**：R3（涉及全部 5 个 `deploy/trading-platform*.service` 单元环境变量、多进程 Worker 生命周期与 SQLite PRAGMA 运行时边界）
- **基线与回滚版本**：`v0.227.2`（`49ee8dc7`）
- **提交范围**：首审基线 `65d17736` + 修复提交 `fc6b3b26`
- **结论**：第 1 轮高深度独立只读审查 `需修复后复核`（P0: 0、P1: 4、P2: 4）→ 全部闭环后第 2 轮独立增量复审 **`PASS`**

## 变更范围

- **部署单元与遥测**：`deploy/trading-platform*.service`（5 个单元）、`src/market/server.ts`、`src/service/health-watch.ts`
- **DEX 进程**：`src/varlighter/{checkpoint-worker,lead-runtime-worker,query-worker,recorder,stats,lighter-signer,lead-store,store,tick-store,feeds,engine}.ts`、`src/dex/command-store.ts`
- **行情进程**：`src/var-screener/{funding-store,history,feed}.ts`、`src/market/observer-data.ts`、`src/vendor/perpetual-metrics-reader.mjs`、`src/monitor/perpetual-feed.ts`
- **执行器与控制面**：`src/web-assets.ts`、`src/http-public.ts`、`src/control/main.ts`、`src/vendor/perpetual-quality-history.mjs`、`src/eth/http-pool.ts` 及 25 个执行器 SQLite 存储文件
- **测试与文档**：`test/memory-footprint.test.ts`、`docs/observability.md`

## 第 1 轮独立审查发现与处置

1. **`[P1]` `checkpoint-worker.ts` 全局 `inflight` 在关闭旧 Worker 后立刻重入时会被旧 Worker `exit` 误杀**
   - **修复**：将 `inflight` 与 `idleTimer` 下沉为每个 `ManagedCheckpointWorker` 实例私有，`terminateManaged` 与 `worker.on('exit')` 仅清理对应实例；补充竞态单测。
2. **`[P1]` `lead-runtime-worker.ts` `hasEnabledLeadWatcher` 只读打开 WAL/锁冲突异常时 fail-closed 返回 `false`**
   - **修复**：仅明确 `/no such table/i` 返回 `false`，其余打开/读取/WAL 恢复异常一律 fail-open 返回 `true`，由读写 Worker 启动恢复或显式报障；补充缺表与损坏文件单测。
3. **`[P1]` `query-worker.ts` `createConcurrencyGate` 在 `active--` 与 waiter 微任务恢复间存在并发击穿窗口**
   - **修复**：改为槽位接力交接（`finally` 中有 waiter 时直接移交槽位不减 `active`，waiter 恢复不再 `active++`）；补充微任务抢占单测。
4. **`[P1]` `perpetual-feed.ts` 省略 `withMarketMetadata` 导致 Bybit 待提交报价丢失 `historyIdentity` 与周期清理**
   - **修复**：恢复 `pendingQuotes.set(key, withMarketMetadata(next, market))`；补充待提交报价元数据单测。
5. **`[P2]` `engine.ts` 停服后 `historyGate` 队列中等待的历史查询任务仍可能唤醒并拉起新 Worker**
   - **修复**：在 `historyAsync` 与 `arbHistoryAsync` 的 `historyGate` 回调入口检查 `if (!running || !looping)` 直接拒绝。
6. **`[P2]` `var-screener/feed.ts` 降级通道先写完时，首次主轮询 `written === 0` 会提前跳过 2 分钟补录窗口**
   - **修复**：仅在当前桶已跑过主轮询（`lastPollBucketAt === bucketAt`）且仍 `written === 0` 时才置位 `settledPollBucketAt`。
7. **`[P2]` 分支基线与 `docs/observability.md` 回滚版本、环境变量覆盖范围不准确**
   - **修复**：变基对齐最新 `origin/main`（`49ee8dc7` / `v0.227.2`），将回滚版本更正为 `v0.227.2`，并明确区分 `/etc/trading-platform/environment`（执行器/MEV）与 systemd drop-in（控制面/DEX/行情）。
8. **`[P2]` 补齐 4 项 P1 失败/竞态回归测试**
   - **修复**：在 `test/memory-footprint.test.ts` 中新增 4 项覆盖用例并全部跑通。

## 第 2 轮增量复审与验证

- 第 2 轮只读增量复审仅看 `65d17736..fc6b3b26`、涉及函数与直接调用方，确认全部 8 项闭环、无新引入回归，结论 **`PASS`**。
- **已运行（Windows 原生）**：
  - `pnpm check`（exit 0）
  - 架构、控制面、DEX、永续、行情、筛选器、可观测性与各模块存储定向测试（共 50+ 测试文件，全数通过，含新增 11 项 `test/memory-footprint.test.ts`）
- **未在本地运行（交由 Linux CI 验收）**：
  - `deploy/test-install.sh`、`deploy/test-platform-systemd.sh`（涉及 `deploy/*.service` 单元环境变量与真实 systemd 启停，推送后在 GitHub Actions Ubuntu runner 上等全套 CI 与发布门禁通过）
  - Windows 非管理员环境下 `test/service.test.ts`（3 项目录 `fsync` EPERM）与 `test/web.test.ts`（1 项 `symlink` EPERM）依赖 Linux 权限语义，由 Linux CI 全量单元测试分片验证

## 主线 CI 发现与补修

- `v0.228.0` 主线 CI（`48157221842`）的 8 组安装测试、9 组真实 systemd 验收、6 片单元测试、`check`、`lint` 与 `watch` 全部通过；仅 `web-browser (1)` 的 `web/browser/loading.test.mjs:95`（未纳入 tsc 检查的 `.mjs` 文件）直接读取了 `loadWebApp().assets` 的 `asset.body`。已修复为 `asset.body ?? gunzipSync(asset.gzip)` 并顺延以 `v0.229.1` 重新发布。
