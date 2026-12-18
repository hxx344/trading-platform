# 全平台总览驾驶舱加载提速与只读快路径优化（cockpit-speed）

2026-12-18，R2（各模块总览轻量只读投影、单事务资产日变动合并、L205/告警/急停热路径零写盘、DEX 只读 IPC 解耦与单飞微缓存、前端静态直连入口与切页缓存留存；零交易执行/撤单/急停写路径语义改动、零鉴权放宽、零数据库 schema 迁移）。回滚基线：**`v0.322.0`**（`c1cd32e4`；变基前首轮审查基线为 `v0.319.1` / `1d876cab`）。本批不改动数据库表结构、配置格式、交易执行器语义或部署脚本，回退至 `v0.322.0` 零数据迁移、完全无损。设计与缓存一致性口径见 [docs/global-risk.md](../global-risk.md) 第 6 节。

## 范围与方法

- 独立只读审查（隔离作者上下文，按 [docs/code-review.md](../code-review.md) D1–D7、[docs/frontend.md](../frontend.md) 及 [LESSONS.md](../../LESSONS.md) L049/L089/L206/L228 执行两轮独立审查）：
  - 首轮审查（原基线 `1d876cab..0910fde5`，变基至 `v0.322.0` 后对应 `c1cd32e4..342996f1`）：检出 **P0 = 0、P1 = 1、P2 = 2、P3 = 2**。
  - 增量复审（新开独立只读复审子代理，覆盖修复区间 `342996f1..e7e82745` 及变基合并点 `c1cd32e4..342996f1`）：逐项核对首轮 5 项缺陷关闭、`v0.320.0` 模拟排噪与手动仓位字段对齐以及 `v0.322.0` 底部行情滚动条兼容性，确认 **P0 = 0、P1 = 0、P2 = 0、P3 = 0** 放行。
- 代码与测试改动文件（`git diff --name-only c1cd32e4..e7e82745`，共 50 个，不含本审查记录）：
  - 后端轻量投影与只读缓存（38 个）：`src/apyx/exec-engine.ts`、`src/apyx/exec/views-resume.ts`、`src/apyx/flash-loop-engine.ts`、`src/apyx/flash-loop/views-resume.ts`、`src/asset/daily-changes.ts`、`src/asset/positions-service.ts`、`src/asset/store.ts`、`src/cap-yt/feed.ts`、`src/cap-yt/http.ts`、`src/dex/host.ts`、`src/exdiv-arb/executor.ts`、`src/funding-arb/feed.ts`、`src/funding-arb/http.ts`、`src/fundingbook/engine.ts`、`src/host-status.ts`、`src/legs/executor.ts`、`src/mev/engine.ts`、`src/native-spread/executor-runtime.ts`、`src/oil/rules.ts`、`src/service/alert-policy.ts`、`src/service/cap-yt.ts`、`src/service/cockpit-wiring.ts`、`src/service/domain-assembly.ts`、`src/service/funding-arb.ts`、`src/service/fundingbook.ts`、`src/service/global-risk.ts`、`src/service/kill-switch.ts`、`src/service/l205-arbiter.ts`、`src/service/l205-wiring.ts`、`src/service/mev-remote.ts`、`src/service/mev.ts`、`src/service/monitor.ts`、`src/service/oil.ts`、`src/service/token-regime.ts`、`src/token-regime/feed.ts`、`src/token-regime/http.ts`、`src/varlighter/engine.ts`、`src/varlighter/scalp-live.ts`。
  - 前端首屏消瀑布与切页瞬时渲染（5 个）：`web/src/App.tsx`、`web/src/live-resource.ts`、`web/src/main.tsx`、`web/src/overview/OverviewPage.tsx`、`web/src/use-live-resource.ts`。
  - 测试与文档（7 个）：`test/asset-daily-changes.test.ts`、`test/asset-store.test.ts`、`test/global-risk.test.ts`、`test/l205-arbiter.test.ts`、`web/browser/overview.test.mjs`、`web/test/live-resource.test.mjs`、`docs/global-risk.md`。

## 审查结论与问题闭环

- **已核实无回归项**：
  - **四进程与鉴权边界（D4）**：`src/service/**` 零导入 `src/varlighter/**`（DEX 仍仅走本地 IPC `overview-summary` / 404 回退 `report-summary`）；`/api/risk/*` 维持会话鉴权，未放入 `read-token.ts` 或 `read-view.ts` `displayGets`；`OverviewPage` 仍经 `memo` 包裹且 `KillSwitchDialog` 保持按需懒加载。
  - **防谎报与时效守恒（L049 / L089 / L206 / L228）**：全路径禁用 `AbortSignal.any()`；DEX 快照超过 15s 或刷新失败立刻丢弃陈旧缓存并诚实标 `error` + `missingSources`；资产日变动修复了倒序数组中 `days.at(-1)` 误取最旧一日的缺陷，且 `readLatestDailyChange()` 与 `readDailyChanges().days[0]` 数值完全一致；主线 `v0.320.0` 模拟排噪与手动仓位标记、`v0.322.0` 底部实时行情滚动条均无回归。

| 等级与编号 | 发现位置与问题 | 修复与验证（`342996f1..e7e82745`） |
| --- | --- | --- |
| P1-1 | `src/service/cockpit-wiring.ts`（L089）：`invalidateOverview({ includeDex: true })` 与 `killSwitch()` 仅清空 `dexSnapshot`，未递增 `dexEpoch` 或中止在途 `triggerDexRefresh()`，急停前发出的慢 DEX IPC 晚到后可回写旧 `on: true` 状态覆盖急停结果 | 引入 `dexEpoch`，失效时同步递增 `dexEpoch`、清空 `dexSnapshot`/`dexLastError`、中止 `dexRefreshAbort` 并清空 `dexRefreshInFlight`；`triggerDexRefresh()` 写入与 `404` 回退前均核对 `epoch === dexEpoch`，`finally` 按句柄身份安全清理，补专项竞态单测验证 |
| P2-1 | `src/service/cockpit-wiring.ts`（L049）：`dexSnapshot.fetchedAt` 取 IPC 完成后时间，将慢 IPC 耗时变相延展 15s 硬过期上限 | 改为在发起 IPC 前记录 `startedAt = nowFn()`（404 回退前重置），同时总览微缓存按采集起点 `sampledAt` 计时，补 2s 慢 IPC + 13.5s 触发 15s 硬过期单测验证 |
| P2-2 | `test/global-risk.test.ts`（D6）：缺少慢 DEX 刷新与急停竞态、500ms–1200ms 冷启动慢响应及预中止/在途中止 `AbortSignal` 专项测试 | 新增 4 项边界/并发与主线对齐单测（含急停竞态、L049 锚点、650ms 慢响应超时报错且后台落盘后复用、预中止零采集与并发单飞单方中止） |
| P3-1 | `src/service/cockpit-wiring.ts`：`readOverview(signal)` 在检查 `signal.aborted` 前即可能启动采集；`triggerDexRefresh()` 启动时未重置 `dexLastError`，后续慢冷读超时可能误报历史 503 | `readOverview` 首行前置检查 `signal?.aborted`；`triggerDexRefresh()` 入口重置 `dexLastError = null` |
| P3-2 | `web/src/live-resource.ts`：未订阅的预取孤儿条目在 `visibilitychange` 触发 `revive()` 时可能重拉且缺失 5s 清理计时器 | `revive()` 发现 `entry.subscribers.size === 0` 直接返回，切后台/离线时立即 `cancel` + 删除条目 + `releaseEnvironment()`，并在 `web/test/live-resource.test.mjs` 补充孤儿回收测试 |
| 变基对齐 | 主线 `v0.320.0` 模拟排噪与手动仓位标记新增了字段读取，轻量投影需同步补齐 | `nativeOverviewStateView()` 传入 `manualMarks()`；`apyx/exec` 补 `wallet.pendingApproves`/`pendingVaultTxs`；`apyx/flash-loop` 补 `WeakMap` 缓存化的 `operatorAddress` 与 `pendingFinalityTxCount`/`lastError`/`listPendingTxs('live')`；`mev` 补 `txVer` 缓存的 `today.reservedEth`/未结清 `transactions`；`web/test/live-resource.test.mjs` 同步更新静态入口 `OverviewPage` 的 `memo` 强断言 |

## 实测提速指标（80ms RTT / 5Mbps 限速，`nonempty` 生产构建）

- **后端采集与并发吞吐**（`test/global-risk.test.ts` 微基准）：14 模块全量无缓存采集均耗 **0.062 ms**，50 并发命中 1s 单飞缓存总耗时 **0.087 ms**（原全量路径含多库重复扫描、90 天快照解析、secp256k1 验签、同步 `DELETE` 写盘与串行 DEX IPC，高负载下耗时数十至数百毫秒乃至秒级超时）。
- **前端首屏瀑布与加载耗时**（Playwright `web/browser/loading.test.mjs` 前后同机对比）：
  - 首屏分块数：**8 → 5**（消除 `OverviewPage.js`、`overview-model.js`、`OverviewPage.css` 3 个异步懒加载串行分块）。
  - `/api/risk/overview` 相对 `/api/shell` 发起延迟：冷开 gzip **+111.4–112.8 ms → +0.03–0.37 ms**，暖开 gzip **+108.2 ms → +0.03 ms**，冷开 identity **+191.4 ms → +0.08 ms**（前端首屏 API 串行瀑布完全归零）。
  - 首屏内容就绪 `contentMs`（含 `v0.322.0` 行情滚动条）：冷开 gzip 中位 **703.2 ms → 530.3 ms（-24.6%）**；暖开 gzip **426.0 ms → 249.8 ms（-41.4%）**；冷开 identity **1177.0 ms → 996.4 ms（-15.3%）**。
  - 从其他页面切回 `#/overview`：由重新拉取等待变为 **首帧 0ms 瞬时渲染保留快照** + 后台静默同步（实测 `< 250ms` 稳定先于 350ms 延迟响应可见）。

## 已运行（基于 `e7e82745`，Windows 原生环境，未使用 WSL）

- `pnpm check`：通过（exit 0）。
- `pnpm run lint:ts`：通过（生产文件 1,213 个、测试文件 524 个，0 违规，`as unknown as 15/15`，遗留 `any 1/1`）。
- `pnpm build:web`：通过（832 ms）。
- 后端与前端单元测试：`test/global-risk.test.ts`（23/23 通过）、`test/l205-arbiter.test.ts`、`test/asset-daily-changes.test.ts`、`test/asset-store.test.ts`、`test/asset-auto-sync.test.ts`、`test/asset-positions-service.test.ts`、`test/native-spread.test.ts`、`test/ticker-tape.test.ts`、`web/test/live-resource.test.mjs`、`web/test/ticker-tape.test.mjs`、`test/architecture.test.ts`、`test/any-signal.test.ts`、`test/read-token.test.ts`、`test/alert-governance.test.ts`、`test/mev-setup.test.ts`、`test/mev-worker-remote.test.ts`、`test/exdiv-arb-executor.test.ts`、`test/fundingbook-engine.test.ts`、`test/workspace-nav.test.ts`、`test/read-view.test.ts`、`test/dex-service.test.ts`、`test/dex-scalp-live.test.ts`、`test/oil-rules.test.ts`、`test/hynix.test.ts`、`test/goldoil.test.ts`、`test/cap-yt.test.ts`、`test/funding-arb.test.ts`、`test/token-regime.test.ts` 全部通过。
- Playwright 无头 Chromium 浏览器验收：`web/browser/loading.test.mjs`、`web/browser/overview.test.mjs`、`web/browser/ticker-tape.test.mjs` **11/11 通过**（1280×800 与 390×844 双视口、急停闭环、L205 降级、切页零白屏、底栏行情滚动条、0 CSP/控制台报错、0 横向溢出）。

## 未运行

- `test/web.test.ts`（Windows 非管理员 `symlinkSync` `EPERM`）与 `test/oil.test.ts` 目录锁用例（Windows NTFS 目录 `fsyncSync` `EPERM`），以及完整 `mev-engine`/`apyx-exec`/`apyx-flash-loop-engine` 长套件与 Linux 全量 `pnpm test`、安装/systemd 验收（均交由发布后主线 Linux CI `ci.yml` 覆盖）。
- 生产 Linux 服务器真实部署验证（由用户正式版发布后自行升级核对）。
