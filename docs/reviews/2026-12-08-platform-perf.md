# 平台热点性能优化（求解器、滑窗统计、读视图缓存与并行类型检查）独立 R2 审查记录

- **日期**：2026-12-08
- **目标版本与回滚基线**：目标正式版 **`v0.219.0`**，回滚基线 **`v0.218.0`**（`fe86d595`）。
- **变更范围与提交链**：
  - **实施基线（`R1_SHA`）**：`200dbfd9`（变基对齐 `origin/main` `fe86d595` 后为 `afc5c6ce`，含 `src/fundingbook/solver.ts`、`src/varlighter/{stats,model,arb-adaptive,arb-history,backtest,engine}.ts`、`src/read-view-server.ts`、`src/asset/{store,fills-replay,performance-metrics,daily-changes}.ts`、`src/apyx/store.ts`、`src/vendor/perpetual-stream.mjs`、`src/monitor/perpetual.ts`、`src/service/{balance-samples,feishu,dependency-history}.ts`、`scripts/check.mjs`、`package.json` 及 6 组新增回归测试）；
  - **审查收敛与文档**：本记录所在提交（关闭首轮全部 P2/P3 项）与 `chore(release): v0.219.0`。
- **风险等级**：**R2（中风险）** — 跨多模块核心算法、只读缓存与本地类型检查工具优化，不触及实盘交易执行边界、凭据鉴权、数据库结构及部署脚本；所有数值与功能校验和与基线完全一致。

## 一、独立只读 R2 审查发现与闭环清单

| 轮次与范围 | 检出统计 | 级别与位置 | 问题摘要 | 修复与状态 |
| --- | --- | --- | --- | --- |
| 第 1 轮全量 (`origin/main..200dbfd9`) | **0 P0 / 0 P1 / 1 P2 / 2 P3** | **P2** `scripts/check.mjs:40-45` | 输出后直接 `process.exit(...)`，在 stderr 为管道且错误输出较大时可能截断尾部诊断 | 同批修复：改为 `process.exitCode = failed ? 1 : 0`，待流自然刷新后退出（已闭环） |
| 第 1 轮 | 同上 | **P3** `src/service/feishu.ts:493-501` | `stmtCache` 未设上限，与 `dependency-history.ts` 的 64 上限保护不一致 | 同批修复：写入前增加 `if (stmtCache.size < 64)` 防御保护（已闭环） |
| 第 1 轮 | 同上 | **P3** `src/asset/performance-metrics.ts:38-49` | `Date.UTC` 对 `0000`–`0099` 年份做世纪映射，与原 `Date.parse` 行为略有差异 | 同批修复：`y < 100` 时调用 `check.setUTCFullYear(y, m - 1, d)` 保持完全一致（已闭环） |

## 二、验证与实测收益汇总

- **类型检查与构建**：
  - `pnpm check`：基线串行全量 48.4s → 冷跑并行 23.4s（2.1x）/ 热增量 6.3s（7.6x），通过；
  - `pnpm build:web`：通过（`built in 1.32s`）。
- **核心模块离线基准（校验和全部与基线精确一致）**：
  - `readViewReply`（`markImmutableView` 100 次 200KB 视图轮询）：63.08 ms → 0.078 ms（**804.6x**）；
  - `apyx/store` 30 次连续历史轮询：327.14 ms → 6.51 ms（**50.3x**）；
  - `asset/store` 20 次读视图：872.07 ms → 82.69 ms（**10.5x**，稳态缓存命中 >300x）；
  - `varlighter` 自适应回测：4,354.51 ms → 447.62 ms（**9.7x**）；参数演化回放：596.60 ms → 74.56 ms（**8.0x**）；无权滑窗：48.28 ms → 13.72 ms（**3.5x**）；
  - `asset/performance-metrics` 200 次计算：278.60 ms → 48.57 ms（**5.7x**）；
  - `fundingbook` 整轮求解（含边际贡献重算）：362.68 ms → 74.70–106.21 ms（**3.4x–4.9x**）；
  - `perpetualPriceIdentity` 5 万次查键：7.06 ms → 2.79 ms（**2.5x**）。
- **测试套件**：
  - `fundingbook`、`varlighter`、`dex-arb-adaptive`、`dex-spread-hotpath`、`asset-*`（含新增缓存失效回归）、`monitor-perpetual*`、`perpetual/*`、`apyx*`、`read-view`、`feishu-*`、`dependency-history`、`samples`、`observability`、`market-monitor` 全部通过；
  - Windows 本机因 POSIX 权限与目录 `fsync` 限制无法覆盖的 `monitor-perpetual-paper` 600 权限断言、`service.test.ts` 目录 `fsync` 及 Linux `install.sh`/systemd 验收，以 GitHub Actions Linux CI 为准。
