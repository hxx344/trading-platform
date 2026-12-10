# 2026-12-10 Bybit 期权自定义多腿策略导入与同步 BTC 永续对冲 R3 审查（v0.256.0）

- **风险定级**：R3（新增手动自定义多腿开仓模式 `manual_custom`、开放 `POST /api/options/custom-preview` 与 `POST /api/options/plans` 手动多腿与固定目标 `BTCUSDT` 永续对冲参数、扩展 `Task.hedge` 持久化与页面实盘确认下单入口）
- **差异区间**：`561685ba..862ca2a5`（对齐 `origin/main` 后对应首轮 R1 基线 `24092daf`、首轮全部 P2/P3 修复 `862ca2a5`；审查执行于变基前等效树 `974a7ae2..f24ad134` 与 `f24ad134..be9a66de`，变基零冲突并经重跑全套验证确认）
- **设计/实现文档**：[options.md](../options.md)「自定义多腿策略导入与同步 BTC 永续对冲（v0.256.0，R3）」、[frontend.md](../frontend.md)「自定义多腿策略导入与同步 BTC 永续对冲（v0.256.0，R3）」
- **回滚版本**：`v0.255.1`（直连主线父版本；原规划基线 `v0.255.0` 亦适用。回滚前先在「组合执行」确认无进行中或待核对任务，并平掉或等待交割所有 `manual_custom` 持仓；无需修改 `config.json` / `secrets.json` 或回退数据库结构）

## 第一轮独立 R3 审查（`974a7ae2..f24ad134`，对齐 `main` 后对应 `24092daf`）

由隔离只读高深度 R3 审查子代理（`Research / inherit`）按 `docs/code-review.md` D1–D7 及 `LESSONS.md`（核对 `L039`、`L049`、`L054`、`L063`、`L084`、`L089`、`L091`、`L092`、`L093`、`L095`、`L100`、`L110`、`L201`、`L205`、`L207`、`L208`、`L209`、`L210`、`L211`、`L212`、`L213`、`L214`）独立审查：

- **P0 / P1**：0 项。
  - 已核实同源评估与风控硬边界（`evaluateCustomCombo` / `reserveCustomRisk` / `maxRiskUsd` / `maxMarginUsd`）、四层 `0 < hedge.qty <= plannedOptionQty` 拦截、服务端同一盘口快照定界与 taker 预检、固定目标 `sizeFixedHedge` 按期权实际成交比例缩放及 `floorToStep`、0 成交/未确认订单/停止/停服跳过、`ContractTrade` 权限与单向持仓检查、`tph-<taskId>` 发单前落盘与 `settleHedge` 分页对账、平仓不触碰永续、登录/CSRF/只读令牌 403 与 `exactKeys` 白名单、以及 `options-ai.sqlite` 完全隔离。
- **P2 / P3（共 5 项，全部修复并闭环）**：

| 级别 | 位置 | 问题与处置 |
| --- | --- | --- |
| P2 | `web/src/api.ts:43` | `POST /api/options/custom-preview` 未列入只读 `query` 白名单，被误判为写操作并影响超时文案与读视图缓存版本；已改为 `options\/(?:plans\|custom-preview)`，并新增超时边界测试 `web/test/options-form.test.mjs`。 |
| P2 | `web/src/OptionsPage.tsx:600-690, 792-813, 1003` | 编辑腿切至未缓存到期日时在途/失败期间 `symbol` 未同步且 `ensureExpiryRows` 静默吞错；已新增 `expiryRowErrors`、`pendingCustomExpiryLeg` 与 `customSyncProblem` 阻断旧 `symbol` 预览、清空 `riskChecked`、禁用开仓，并在「立即刷新」/重选到期日恢复；已补充 Playwright 502 失败与恢复验收 `web/browser/options-custom.test.mjs`。 |
| P2 | `test/options-custom.test.ts:1022-1035` | 失败路径测试内联自写 `onTaskFinished` 条件，未接入真实 `optionsAiHooks`；已改用生产 `optionsAiHooks(() => fakeAi)` 实测零成交与手动停止不触发 `reopenUnfilled` / `resolveOpenProposal`。 |
| P3 | `web/src/styles.css:1157` | `.chain-quick-btn` 使用了未定义变量 `--sans`；已修正为 `--font-sans`。 |
| P3 | `web/src/OptionsPage.tsx:742`, `web/src/OptionsRfq.tsx:248` | 移除 `pickContractRow` 中不合理的 `availableBalanceUsd` 行权价兜底；`OptionsRfq` 在 `manual_custom` / `trend_m50` 下不再拼接无关的 `· 每腿 ... BTC`。 |

## 第二轮只读增量复审（`f24ad134..be9a66de`，对齐 `main` 后对应 `24092daf..862ca2a5`）

由独立只读复审子代理（`Research / flash`）按《修复与复核》核验：
- **结果**：**P0 = 0，P1 = 0，P2 = 0，P3 = 0**，无需升级深审，全部上一轮 P2/P3 意见均已真实闭环且无回归。

## 验证证据

- 类型检查：`pnpm check`（通过）
- 前端构建：`pnpm build:web`（通过）
- 定向单测：`node --import=./scripts/test-stdout-guard.mjs --test --test-reporter=dot web/test/options-form.test.mjs test/options-form.test.ts test/options-custom.test.ts test/options-hedge.test.ts test/options-ai-http.test.ts test/options-ai-form.test.ts test/read-view.test.ts test/architecture.test.ts test/options.test.ts test/trading-module-http.test.ts test/trading-module-manifest.test.ts`（全部通过）
- 浏览器离线验收：`node --test --test-reporter=dot web/browser/options-custom.test.mjs web/browser/options-taker.test.mjs web/browser/options-ai-multi-group.test.mjs`（1280px 与 390px 宽度共 10 项全部通过，零 CSP 违例、零异常、零横向溢出）
- 未本地直接覆盖：真实 Bybit 主网账户下单与部分成交缩放、以及将在合并推送时于 Linux CI 执行的全套矩阵（含 `ci.yml` 与 `release.yml`）。
