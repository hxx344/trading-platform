# 原生跨所 4/6/8 腿资金费率套利求解器独立审查

2026-12-26，R2。变基对齐最新主线 `c96d10c9`（`v0.389.1`）后的功能与修复范围 `c96d10c9..9669bacd`（核心实现与首轮修复 `c96d10c9..88cd884d`，主线 CI 分片并发门禁优化 `425f9fc6..9669bacd`，共 22 个业务/测试/文档文件）。仅新增纯只读内存多腿组合求解、16 槽有界 LRU 缓存、公开只读令牌显式字段白名单投影及 `#/funding-arb` 页内懒加载「多腿求解」工作区；零实盘交易写操作、零新增外部交易所网络请求、零 SQLite 表结构变更或写库。作者自审后，由隔离作者会话上下文的独立只读审查代理执行 D1–D7 首审及两轮定向增量复核闭环（`P0=0, P1=0, 未闭环 P2=0`）。回滚到已核验正式版 [v0.389.1](https://github.com/hxx344/trading-platform/releases/tag/v0.389.1)（`c96d10c9b52bb0aee355ede71ed68bfc77a01b11`），正式版及 8 份锁定签名附件已核实，无需数据或配置迁移，旧页面忽略新增 `localStorage` 偏好键，直接切回即可无损恢复。

## 1. 提交区间与涉及文件（22 个文件）

- **提交映射与变基核对**：首审基线 `c96d10c9..3d13277f`（`d11c5bc0`、`0ee018ec`、`780e77fa`、`3d13277f`，对应变基前 `954ed3bc..c0617cde`），增量修复区间 `3d13277f..88cd884d`（`bba967fe`、`bf0910e9`、`88cd884d`，对应变基前 `c0617cde..69991c23`）。主线 `v0.389.0..v0.389.1` 仅涉 `cap-yt` 模块，与本批次 22 个文件零重叠。
- **服务端求解内核与接线（9 个文件）**：`src/funding-arb/{multi-leg-types,multi-leg-returns,multi-leg-solver,store,feed,http,module}.ts`、`src/read-token.ts`、`src/service/funding-arb.ts`。
- **前端工作区（4 个文件）**：`web/src/funding-arb/{funding-arb-multi-leg-form.ts,FundingArbMultiLeg.tsx,FundingArbPage.tsx,funding-arb.css}`。
- **脚本与必测登记（2 个文件）**：`scripts/{dev-funding-arb,test}.ts`。
- **测试套件（4 个文件）**：`test/{funding-arb-multi-leg-solver,funding-arb-multi-leg-http}.test.ts`、`web/test/funding-arb-multi-leg-form.test.mjs`、`web/browser/funding-arb-multi-leg.test.mjs`。
- **模块与前端文档（3 个文件）**：`docs/{funding-arb,frontend,module-index}.md`。

## 2. 首审问题与增量复核闭环明细

首审检出 **0 P0、1 P1、2 P2**；增量复核逐项核对改动函数、直接调用方及失败路径断言后全部关闭（最终 **`P0=0, P1=0, P2=0`**）：

| 分级 | 首审可复现问题与位置 | 增量修复与复核验证 |
| --- | --- | --- |
| **P1-1** | `src/funding-arb/multi-leg-solver.ts`：当全部标的对在共同截止时刻均有 `settled` 累计年化时，`evaluatePortfolioHistoryAndStability` 将 `stability.source` 标为 `'settled'` 并以 `settledWeightedMean / sampledStab.stdDiff` 跨源计算夏普比；在 `!sampledStab?.sufficient` 短样本或超限缺口下凭 `settledWeightedMean >= 0.05` 硬置 `grade = 'medium'`，且漏判 `settledWeightedMean > 0.005 && currentWeightedNetAnn < -0.005` 的反向费差反转（违反 D1 口径一致性、L230 同源原则与短样本不评级规则）。 | `bba967fe`：`yield` 历史均值保持优先采用全组合 `commonAsOf` 对齐的 `settled`（否则同源回落 `sampled`）；`MultiLegStabilityMetrics` 全部序列统计量统一 100% 同源取自 2K 腿共同 15m 采样桶 `sampledStab`，移除短样本硬赋 `medium` 与评分额外加分分支，补齐双向 `±0.005`（`FUNDING_ARB_FLIP_DEADBAND_ABS`）死区反转检测。`test/funding-arb-multi-leg-solver.test.ts` 新增 3 组失败路径回归断言通过。 |
| **P2-1** | `web/src/funding-arb/FundingArbMultiLeg.tsx`、`web/browser/funding-arb-multi-leg.test.mjs`：① `setQuery(prev => ...)` 纯状态更新器内同步调用 `setAnchorInput` / `setAnchorError`，且在 `category='crypto'` 输入 `equity:KORU` 报错后切换类别至 `股票ETF` 或 `全部` 时残留 `anchorError` 未重验；② 浏览器用例以模拟 `multiLegHandler` 覆盖了真实 `fundingArbHttp(fundingArbViews(feed))` 路由。 | `88cd884d`：① `funding-arb-multi-leg-form.ts` 新增 `resolveMultiLegCategoryChange`，移出 `setQuery` 内部副作用并按新类别即时重验当前 `anchorInput`（表单单测与浏览器用例均覆盖切类别立即清错生效）；② 新增直连真实 `fundingArbHttp(fundingArbViews(feed)) -> feed.multiLegView -> solveMultiLegFundingArb`（预热 64 个 15m 桶）的无头 Chrome 双视口端到端联调用例并通过。 |
| **P2-2** | `docs/funding-arb.md`、`scripts/test.ts`：配合 `[P1-1]` 修复校准文档中收益历史均值与组合时间序列稳定度的同源口径说明，并在 `NEUTRAL_ARB_STRATEGY_TESTS` 补登记核心求解单测。 | `bf0910e9`：`docs/funding-arb.md` 已明确写准 `yield` 与 `stability` 各自同源统计规则；`scripts/test.ts` `NEUTRAL_ARB_STRATEGY_TESTS` 已同时登记 `test/funding-arb-multi-leg-solver.test.ts` 与 `test/funding-arb-multi-leg-http.test.ts`，同受必测存在性守卫保护。 |
| **CI 门禁增量** | `v0.390.0`（`425f9fc6`，`ci.yml` `51946424139`）在 2 核 Ubuntu runner `TP_TEST_CONCURRENCY=6` 并发分片 `test (4)` 中截获两项高负载退化（其余 `check`、`watch`、5 组 `install`、5 片 `web-browser` 与 4 片单测全过，发布门禁 `51946423520` 正常阻断未发版）：① 首轮因 OS 多进程抢占触发 45ms 软时间预算，5 个拓扑池全局混排导致 `4 腿` 候选落在后段被整批饿死（`count4Leg === 0`）；② 次轮重跑因单次求解内跨候选重复解码 15m 序列两千余次并重算同元组协方差，总墙钟 `61.16ms` 越过 `60ms` 断言。 | `9669bacd`：单次类别求解内新增 `createCategoryEvalCache`（只读复用 `(assetKey, venue)` 15m 费率网格位图与有序 `assetIndices` 协方差，非对齐样本自动回退原双指针算法，零跨请求状态）；`generateTopologyProposals` 改为各拓扑池内降序后跨池轮转（round-robin）交错合并，配合 `MIN_GUARANTEED_PROPOSALS = 30` 保底评估；新增首帧后模拟 `+120ms` 抢占超时的失败路径单测。全新独立只读复审员核验通过（`P0=0, P1=0, P2=0`）；保留已推标签 `v0.390.0`，以 `v0.390.1` 正式发布。 |

## 3. D1–D7 已核实不变量

- **D1 结果正确性与金融口径**：输出组合严格满足 `legCount ∈ {4, 6, 8}`，每个标的跨所多空名义精确 1:1 配平（全局净敞口 = 0）；每一个参与交易所内部均同时持有多腿与空腿，且对冲后单所 1 日波动 `σ_e = √(x_e^T Σ x_e) < σ_{e,raw}` 满足 `minVolReductionPct`；协方差矩阵仅在涉及标的全体共同有效 15m 开市时间点上由 `S*(scale*C*C^T)*S + D_ridge` 构造（严格半正定、零未来函数泄露、剥离 `marketStatus === 'closed'`、`bookOffset === 0`、源时间未前进及连续零收益冻结平线）；`crypto:*` 与 `equity:*` 严格隔离，排除 `hl-spot`/`hl-staked` 合成现货腿与 `scaled === true` 未对齐倍率腿，`[0.5, 2.0]` 跨所中价比异常过滤生效；ROE 分母为 `∑_e Req_e`，单边名义与双边总名义 2 倍关系、`holdingHours` 与 `8760h`/`365d` 及 `paybackDays` 自洽；任一腿缺失新鲜点差或费率时严格置 `costComplete = false`（净指标与总磨损置 `null` 并附 `missingCostNote`，全部 6 种排序下均排在完整成本组合之后）。
- **D2 状态、缓存、时效与性能**：严格执行 L208 源时间判龄（过期费率撤腿、仅盘口过期剥离点差降级）与 `legIdentity` 同代合约身份核验（恢复期返回 `503 history_warming`）；12 所 × 32 标的 × 288 桶全市场求解 `< 60ms`（45ms 时间预算剪枝）；`feed.multiLegView` 16 槽有界 LRU 缓存同时受 5s TTL、`snapshotExpiryAt` 单腿最早源过期时刻、采样 30m 边界、结算到期与 15m 桶翻转共同约束，零新增外部网络请求、零 SQLite 写操作；前端 `useLiveResource` 仅在「多腿求解」页签激活时轮询，切走即停，离线、失败或超期时显著标明陈旧。
- **D3/D4 安全、权限与 CSP**：无实盘写入口；`src/read-token.ts` 在 `READ_TOKEN_ROUTES` 登记 `/api/funding-arb/multi-leg`（`scope: 'public'` + 精确查询参数白名单，未知或越权参数 `403 read_only`），`readTokenFundingArbMultiLegView` 显式逐字段白名单投影（未登录 `401`、`touch: false`、零 `watchlist`/持仓隐私泄露）；前端业务 DOM 零内联 `style=`（评分条与配资占比条均使用原生 `<progress>`）、零 `<style>`/`<script>`、零硬编码色值，全部限定在 `.aster-desk .funding-arb-*` 设计令牌下。
- **D5/D6/D7 真实入口、包体积预算与变更卫生**：`web/src/workspace-nav.ts` 保持 30 个顶层菜单项零改动；首屏包 `468,600 B` raw / `139,505 B` gzip（低于 `600,000 B` / `170,000 B` 预算）；前后端共享模块零 `node:*` 依赖，无 `.only`、临时开关或调试残留，模块文档 [funding-arb.md](../funding-arb.md) 与 [frontend.md](../frontend.md) 已回填实际做法与回滚基线 `v0.389.1`。

## 4. 检查结果与未运行项

- **已运行（Windows 原生 PowerShell 5.1，零 WSL）**：
  - `pnpm check`：通过（`tsconfig.json` + `web/tsconfig.json` + 5/5 架构与源码契约检查）；
  - `pnpm lint:ts`：通过（生产文件与测试文件 0 违规，0 新增 `any` / `as unknown as`）；
  - `pnpm build:web`：通过（2452 模块生产构建通过，首屏包满足预算）；
  - 单元与 HTTP 集成测试：`node --test test/funding-arb-multi-leg-solver.test.ts test/funding-arb-multi-leg-http.test.ts web/test/funding-arb-multi-leg-form.test.mjs web/test/funding-arb-form.test.mjs test/funding-arb.test.ts test/funding-arb-strategies.test.ts test/read-token.test.ts test/web-css.test.ts test/workspace-nav.test.ts` —— **111/111 全部通过（0 失败）**，另在后端接线阶段跑通 `test/security-audit.test.ts`；
  - 无头 Chrome 双视口（`1280×800` 与 `390×844`）验收：`node --test --test-concurrency=2 web/browser/funding-arb-multi-leg.test.mjs web/browser/funding-arb.test.mjs web/browser/sidebar.test.mjs web/browser/loading.test.mjs` —— **26/26 全部通过**（含直连真实 `fundingArbHttp(fundingArbViews(feed))` 全链路联调、30 项侧栏零溢出、零横向溢出、零内联 `style=`、零 CSP 报错）；
  - 变基至 `v0.389.1`（`c96d10c9`）后再次复跑 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 及 `test/funding-arb-multi-leg-solver.test.ts`、`test/funding-arb-multi-leg-http.test.ts`、`web/test/funding-arb-multi-leg-form.test.mjs` 核心套件确认零回归。
- **未运行项及原因**：
  - 真实交易所线上接口、实盘账户与生产服务器部署：本批次为纯只读求解与监控展示，按 `AGENTS.md` 边界不接触实盘与生产环境，服务器升级由用户自行执行；
  - Linux 专项与全量分片 `pnpm test` / `pnpm test:web-browser`：交由正式发布推送后的 GitHub Actions 主线 `ci.yml` 与签名发布 `release.yml` 门禁验收。
