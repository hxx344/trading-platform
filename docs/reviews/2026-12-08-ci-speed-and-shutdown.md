# DEX/行情停服 10s 挂起修复与 CI 全面提速三轮独立 R3 审查记录

2026-12-08，**R3 高风险**（涉及 DEX 唯一写者进程 `src/dex/main.ts`、`src/dex/server.ts`、`src/varlighter/engine.ts` 与公开行情服务 `src/market/{main,server,protocol,funding-ranking-data}.ts` 的 `SIGTERM` 退出与落盘收口边界，以及 `deploy/test-platform-systemd.sh` 的 root 验收脚本历史包缓存路径）。

- **提交范围**：`origin/main..302ecff9`（即 `92e42817`、`a9918bb5`、`302ecff9`）
- **涉及文件**：`src/dex/{main,server}.ts`、`src/varlighter/engine.ts`、`src/market/{main,server,protocol,funding-ranking-data}.ts`、`.github/workflows/ci.yml`、`deploy/ci-release-checksums.txt`、`deploy/test-platform-systemd.sh`、`scripts/{ci-systemd.mjs,test.ts,test-browser.mjs,test-durations.json}`、`test/{ci-systemd,ci-workflow-guard,dex-service,market-funding-ranking,market-monitor,market-observers,options}.test.ts`、`web/browser/{fixture,strict-server}.mjs`、`web/browser/{asset,dex-accounts,hynix,loading,m50,mev,monitor-loading,monitor,resource,session}.test.mjs`
- **不改动范围**：`deploy/install.sh`、`deploy/package.sh`、`scripts/check-signal-runtime.mjs`、`scripts/wait-ci.ts`、`.github/workflows/release.yml` 及所有交易执行/资金逻辑。
- **回滚版本**：`v0.211.0`（纯进程停服与 CI/测试侧改动，无需配置或数据库迁移，直接回退即可）。

## 根因与做法

1. **修复 Node 24 undici `CONNECTING` WebSocket 导致的 10s 停服挂起（R3）**：
   - `deploy/test-platform-systemd.sh` 在 `IPAddressDeny=any` 隔离下启停服务时（以及生产环境遇上游断网/黑洞时），Node 24 对 `CONNECTING` 态 `WebSocket` 调用 `close()` 不释放底层 10s `connectTimeout` 句柄，致使 `dex`/`market` 进程在数据库与 IPC 全关后仍硬挂 10s。
   - `src/dex/main.ts`：`startDex().stop()` 通过共享 `stopPromise` 实现幂等，依次停收 IPC 套接字（`src/dex/server.ts` 同步置 `closed` 并在 `await readInput` 后拒绝新派发）、等待 `server.close` 与 `loop`（`src/varlighter/engine.ts` `finally` 同步增补 `replayWorker.terminate()` 等待，完整收口所有 trader/worker/recording/SQLite 与遥测刷盘），仅在 CLI `main()` 入口的 `SIGTERM`/`SIGINT` 与 `ready` 失败收口后调用 `process.exit(process.exitCode ?? 0)`。
   - `src/market/{protocol,funding-ranking-data,server,main}.ts`：`createMarketServer().close()` 保留全同步停服语义，以 `try/catch` 隔离单个 `group.close()` 同步抛错并返回永不拒绝的幂等 `Promise<void>`，等待 `server.close` 与 `fundingRanking` 在途 `checkpoint.save` 异步写盘完成；CLI `main()` 在 `SHUTDOWN_DRAIN_MS = 2_000` 有界兜底后主动退出。
2. **单测分片调度与头部慢单测提速**：
   - `scripts/test.ts`：`shardFiles()` 与全量执行统一复用 `makeWeight` 最长优先排序；`test/executor-modules.test.ts` 与同分片其余文件在 `configuredConcurrency !== 1` 时并发执行（保持 `--test-isolation=none` 独立进程、缓冲输出、`SIGINT`/`SIGTERM` 转发回收、改用 `process.exitCode` 避免管道截断）；`.github/workflows/ci.yml` 的 `test` 作业启用 `TP_TEST_CONCURRENCY=4` 与 `${{ runner.temp }}/node-compile-cache`。
   - `test/options.test.ts` 与 `test/market-monitor.test.ts` 开启文件内 `{ concurrency: 4 }` 并发（`test/market-observers.test.ts` 保持串行以遵守 `startService()` 的全局 `teeStream` 单链约束）。
3. **浏览器测试共享环境与并发**：
   - `scripts/test-browser.mjs` + `web/browser/fixture.mjs`：单分片共享一个 `chromium.launchServer({ handleSIGINT: false, handleSIGTERM: false })`（各页仍独立 `BrowserContext`），单文件直跑自动回退 `chromium.launch()`。
   - `web/browser/strict-server.mjs`：新增 `openStrictServer()`，通过剥离内部头 `x-tp-strict-id` 的代理中间件让 `asset.test.mjs` 与 `resource.test.mjs` 文件级复用单个 Vite 实例，并完整处理 `proxyRes`/`proxyReq`/`req` 异常、未命中返回 502 JSON 及启动失败清理。
   - `monitor-loading`、`loading`、`dex-accounts` 并发独立数据集/视口（`loading` 仍按 `[empty..., nonempty...]` 顺序输出 `web-loading-baseline.json`），其余 7 个浏览器文件开启文件内 `{ concurrency: 2 }`。
4. **CI 编排、历史发布包缓存与外部信任锚**：
   - 固化 6 个历史版本（`v0.63.0`、`v0.64.0`、`v0.66.0`、`v0.89.0`、`v0.131.0`、`v0.166.2`）12 条不可变 SHA-256 至 `deploy/ci-release-checksums.txt`，`.github/workflows/ci.yml` 按 `hashFiles('deploy/ci-release-checksums.txt')` 为需要历史包的 5 组 `platform-systemd` 分场景缓存，并将 `deploy/ci-release-checksums.txt` 纳入 `platform-plan` 影响路径表与 `test/ci-workflow-guard.test.ts` 守卫。
   - `deploy/test-platform-systemd.sh` 的 `download_release()` 读写缓存全程降权至非 root `cache_owner`（`runuser -u "$cache_owner"`），读拒绝符号链接并强制以仓库固化信任锚校验，写使用 `mktemp -d` + `trap` + 显式 `|| exit 1` + `mv -T` 原子替换；`broken_dual` 改用 `gzip -n -1`；`scripts/ci-systemd.mjs` 矩阵按耗时最长优先排布；只读作业补齐 `persist-credentials: false`（`check` 与 `platform-plan` 因需 `git fetch origin` 保持默认）；同步 `scripts/test-durations.json` 浏览器与慢单测实测权重。

## 实测对比（Ubuntu 24.04 全套 33 任务 CI）

对比优化前主线全套基线 [47890693318](https://github.com/hxx344/trading-platform/actions/runs/47890693318)（2,692s / 44.9m）与优化后全绿分支验收 [47913698966](https://github.com/hxx344/trading-platform/actions/runs/47913698966)（`302ecff9`，33/33 通过，2,240s / 37.3m，且多覆盖了 `v0.209.0`–`v0.211.0` 新增单测与 `web/browser/mev.test.mjs`）：

- **总机时**：44.9m → **37.3m**（净省 **452s / 7.5m**）
- **`platform-systemd`（9 组）**：总机时 **1,112s → 845s**（**-267s / -24%**）；`components` 159s → **80s**（-50%）、`dex-keys` 93s → **36s**（-61%）、`dex-handoff` 153s → **102s**（-33%）、`migration` 108s → **80s**、`port` 143s → **123s**、`topology` 112s → **95s**、`downgrade` 141s → **130s**
- **`test`（6 片）**：总机时 **368s → 270s**（**-98s / -27%**），单片 `npm test` 31s–50s → **24s–31s**
- **`web-browser`（2 片，10 文件）**：总机时 **127s → 102s**，实跑 50s/35s → **37s/30s**（`monitor-loading` 31.2s → **16.6s**）
- **`platform-plan`**：19s → **15s**；**`check`**：47s → **38s**

## 独立只读审查记录

- **一轮双路独立 R3 审查（`c017cd27..6e66de4b`）**：
  - 后端/部署/CI 路：发现 **2 条 P1**（`download_release()` root 直接按路径读写 `runner` 可写缓存目录违背 L201；缓存 `SHA256SUMS` 自签校验缺少外部信任锚）、**3 条 P2**（`check` 误加 `persist-credentials: false`、`createMarketServer().close()` 缺单模块同步抛错隔离、新增停服单测缺外网阻断与 `market` 监听失败覆盖）、**2 条 P3**（硬编码缓存版本缺守卫、`src/dex/server.ts` 停服后读完请求体未拦）。
  - 单测/浏览器路：P0/P1 为 0，发现 **6 条 P2**（`test/market-observers.test.ts` 并发 `startService()` 破坏 `teeStream` 单链、`scripts/test.ts` 缺信号转发与 stdout 刷盘、`scripts/test-browser.mjs` 缺 `handleSIGINT/SIGTERM: false`、`web/browser/strict-server.mjs` 缺代理流异常与未命中 502 及启动失败清理、`asset`/`resource` 并发 `before()` 部分失败泄漏）与 **1 条 P3**（`TP_TEST_CONCURRENCY=1` 并发与权重计算重复）。
  - 全部 14 项已在 `a9918bb5` 修复（连同 `rebase` 到最新主线 `v0.211.0`）。
- **二轮增量独立只读复审（`92e42817..a9918bb5`）**：确认一轮全部 12 类 14 项已关闭，捕获 **1 条新增 P2**（`deploy/test-platform-systemd.sh:136-144` 缓存写回子 shell 位于 `||` 左侧导致 Bash 抑制 `set -e`），连同 Ubuntu CI `47912249183` 报出的 3 处 `shellcheck` SC2016 在 `302ecff9` 一并修复。
- **三轮聚焦独立只读复审（`a9918bb5..302ecff9`）**：确认二轮 P2 与 `scripts/test-durations.json` 合法性/零过期/守卫一致性全部闭环，**P0=0 / P1=0 / P2=0 / P3=0**，通过。

## 已运行

- 本机 Windows 原生：`pnpm check`；`pnpm build:web`；`node --test test/ci-workflow-guard.test.ts test/ci-systemd.test.ts test/ci-signal-plan.test.ts test/dex-service.test.ts test/market-funding-ranking.test.ts test/market-monitor.test.ts test/market-observers.test.ts test/options.test.ts`；`BROWSER_SHARD=1/2` 与 `2/2` 的 `node scripts/test-browser.mjs`（含 `TP_WEB_BASELINE_REPORT` 10 组完整校验）；Git Bash `bash -n deploy/test-platform-systemd.sh`。
- Ubuntu 24.04 GitHub Actions 全量验收：[47913698966](https://github.com/hxx344/trading-platform/actions/runs/47913698966)（`302ecff9`，33/33 全绿，含 `shellcheck`、`test/dex-service.test.ts` Linux 黑洞 WebSocket `SIGTERM` 及监听失败子进程实测、6 片单测、2 片浏览器与全部 9 组真实 `platform-systemd` 热缓存验收）。

## 未运行

- 生产 Linux 服务器真实上游交易所断网场景下的升级重启实测（已由 Ubuntu CI `IPAddressDeny=any` 9 组真实 `systemd` 服务与回环黑洞 `CONNECTING` WebSocket 子进程测试等价覆盖；合入后将由 `ci-perf-guard.yml` 在主线首次运行中刷新 EWMA 动态分片缓存）。
