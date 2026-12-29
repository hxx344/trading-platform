# 合约价差独立入口与 CrossEx 组合开仓均价价差展示

2026-12-30，R2。覆盖两项互不耦合的产品与工作台升级：

1. **合约价差独立入口（`#/perpetual`）**：将「合约价差」从「行情监控」（`#/monitor`）子页签拆为左侧栏「市场与机会」下独立一级入口，复用共享运行监控开关状态机与旧 `?monitor=perpetual...#/monitor` 深链无痕重定向，详见 [frontend.md](../frontend.md#合约价差独立入口perpetual2026-12-30r2回滚版本-v04180) 与 [monitor.md](../monitor.md#合约价差独立入口2026-12-30r2回滚版本-v04180)。
2. **CrossEx 组合开仓实际价差与两腿均价展示**：以成本账本与连续成交记录双证据交叉核验并 fail-closed 展示有仓配对的当前持仓周期加权开仓均价与实际开仓价差（bp），详见 [crossex.md](../crossex.md#组合开仓实际价差与两腿均价展示r2回滚版本-v04180)。

两项改动均不修改下单、平仓、调仓、ADL、凭据鉴权、HTTP 写接口或 SQLite 持久化表结构。回滚目标为已核实全部 9 项正式附件的 [v0.418.0](https://github.com/hxx344/trading-platform/releases/tag/v0.418.0)（`a836d5e5`），可直接回退，无需数据或配置迁移。

## 范围与两轮独立审查

- **提交范围（对齐 `origin/main` `a836d5e5` 后）**：Task A 基线 `2b1c30b0`（原 `6d699a2e`）、Task B 基线 `918bc060`（原 `d20effcc`）、P2 闭环修复 `bfa1c10f`（原 `53b06e63`）与本审查记录。
- **审查过程**：两项基线分别由独立只读子代理隔离作者上下文完成首审（Task A `e4df16c8`、Task B `56e6e9b6`），均确认 **P0: 0、P1: 0**，合计检出 5 项 P2 与 1 项 P3；全部 5 项 P2 在修复提交中闭环并补充失败路径测试，随后由新开只读轻量复审子代理（`4d81298a`）按 `docs/code-review.md`《修复与复核》核验增量差异与直接调用方，确认 **P0: 0、P1: 0、P2: 0、P3: 0**，无需升级深审。
- **对齐主线说明**：合入前 `origin/main` 前进至 `v0.418.0`（`a836d5e5`），变基后 Task A 无冲突，Task B 与 `v0.418.0` 在 7 个文件的相邻位置存在纯叠加冲突，均保留双边完整语义（`holding` 综合净收益、行内平仓/暂停与 `entryBasis` 均价价差并存）并重新通过构建、单测与双视口浏览器回归。

| 轮次与级别 | 问题摘要、处理与核验依据 |
| --- | --- |
| 首审 Task A P2-1 | `MonitorPerpetual.tsx` 的 `activeSearch` 在 `pushWorkspace` / `releaseOverrides` 后未同步，切回 `#/monitor` 时残留 `?perpView=...`。现升级为 `activeSearchRef` 并在挂载、`restore`、`pushWorkspace` 与 `releaseOverrides` 同步；`web/browser/list-filters.test.mjs` 新增从 `funding-ranking` 离开至 `#/monitor` 清空参数及 `goBack()` 还原断言。 |
| 首审 Task B P2-1 | `portfolio-risk.ts` 调用 `store.readRecent` 未捕获异常，且 `ledger.ts` 的 `readRecentSnapshot` 缺 `Number.isSafeInteger(limit)` 守卫、关闭态 `Book.readRecent()` 未短路、`primary.close()` 未清缓存。现已全部补齐，`test/crossex-portfolio-entry.test.ts` 覆盖 `SQLITE_BUSY` 抛错降级 `history-truncated`、`NaN`/`1.5`/`0` 与主/副账本关闭后返回 `null`。 |
| 首审 Task B P2-2 | `portfolio-entry.ts` L230 存在与 L209-L212 重复的 `costAt` 判断，且回溯周期内未校验 `order.at`（ADL 减仓保留旧 `cost.at` 时漏 L054）。现删除重复判断并在回溯有效成交时校验 `account.at < order.at` 降级 `unverified`，`test/crossex-portfolio-entry.test.ts` 补充对称 ADL 过期快照断言。 |
| 首审 Task B P2-3 | `checkRepairContamination` 在 `spreadComparable === true` 时未直接拦截非 ADL `cx-reb-`，与 `docs/crossex.md` 口径存在细微偏差。现前置 `if (isNonAdlReb) return false;`，`test/crossex-portfolio-entry.test.ts` 新增等量组合含非 ADL `cx-reb-` 返回 `repair-adjusted` 用例。 |
| 首审 Task B P2-4 | 低价非 PEPE 合约开仓均价按固定 6 位小数会截断有效数字。现改为自适应小数位（PEPE 或 `< 0.001` 保留最多 12 位、`< 0.1` 保留 8 位、常规 6 位），同步更新 `docs/crossex.md`，并在 `web/test/crossex-insights.test.mjs` 增加 `FLOKI`（`0.00001588`/`0.00001592`）与 `< 0.1` 精度断言。 |
| 首审 Task B P3-1 | 建议拆分 `docs/module-index.md` 索引条目归属；因两项属同批发布保留紧邻登记，不阻塞合入。 |

## 验证与未覆盖项

- **静态与构建（对齐 `v0.418.0` 后 `bfa1c10f` 实测通过）**：`pnpm check`（`tsc` + 5/5 架构与契约测试）、`node scripts/lint-ts.mjs`（0 违规，`as unknown as` 12/15，遗留 `any` 1/1，修复提交实测）、`pnpm build:web`、`git diff --check`。
- **单测与浏览器回归（对齐 `v0.418.0` 后 `bfa1c10f` 实测通过）**：
  - 单测：`test/crossex-portfolio-entry.test.ts`、`test/crossex-portfolio-income.test.ts`、`web/test/crossex-insights.test.mjs`、`web/test/perpetual/monitor-link.test.mjs`、`web/test/workspace-nav.test.mjs`、`web/test/command-palette-model.test.mjs` 全部通过（另 `FIX1` 前已跑通 `test/crossex-portfolio-cost.test.ts`、`test/crossex-portfolio.test.ts`、`test/crossex-history.test.ts` 及 Task A 18 组路由/状态/导航单测）。
  - 1280×800 与 390×844 无头浏览器验收：`web/browser/crossex-insights.test.mjs`、`web/browser/crossex-portfolio.test.mjs`、`web/browser/list-filters.test.mjs`、`web/browser/loading.test.mjs`、`web/browser/sidebar.test.mjs`、`web/browser/monitor.test.mjs` 全部通过（零控制台错误、零 CSP 违规、零横向溢出，390px 组合行高 `< 340px`；另基线阶段已跑通 `ticker-tape.test.mjs` 与 5 组 `monitor-loading-*.test.mjs`）。
- **未运行项**：本机 Windows 非管理员权限下 `test/web.test.ts:51` 符号链接用例受 `EPERM` 限制（同文件其余 13 项含分块隔离与 CSP 均已通过），Linux POSIX/systemd 与全量 `pnpm test` 交给正式发布主线 CI 核验；未连接真实交易所账户或部署服务器。
