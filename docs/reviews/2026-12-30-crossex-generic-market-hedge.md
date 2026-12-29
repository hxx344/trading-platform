# 2026-12-30 CrossEx 通用双腿首轮对冲误杀修复与可选市价对冲审查记录

## 范围与结论

- **审查基线与分支**：独立工作树 `D:/trading-platform-cx-market-hedge-1230`（分支 `feat/crossex-generic-market-hedge`）。首审隔离审查提交区间 `2ca93346..b916c416`，首审修复增量 `b916c416..45ee6d33` 由全新隔离只读子代理完成复审；同步至最新主线 `0667deaa`（`v0.422.0`）后对应重放提交 `7d750743` 与 `4293078e`（仅在 `CrossExProgressPanel.tsx` 与三栏工作台 `const mode = modeLabel(...)` 对齐合入 `plan.hedgeOrderType`），并随本记录补齐复审 P2 跨期 `pendingTrades` 接管测试与 P3 盘口首档越界价展示。
- **风险定级与门槛**：**R3**（涉及 CrossEx 通用双腿首轮对冲推送守卫、`recheckAccount()` 时钟与证据投影、数量配比 `LIMIT/IOC` 有限档位深度校验、四所可选 `MARKET/IOC` 市价对冲下单/保证金/档位/容量边界、价格保护带拒单分类与前端预览/确认/暂停弹窗）。复审结果：**P0 = 0，P1 = 0，全部 P2/P3 已闭环**，满足 R3 合并门槛。
- **回滚版本**：可回滚至 [`v0.422.0`](https://github.com/hxx344/trading-platform/releases/tag/v0.422.0)（`0667deaa`）。无 SQLite 表结构变更，`Plan.hedgeOrderType` 缺省不落盘以保持旧计划与 `cmd.hash` 幂等兼容；回滚前暂停任务，按原号核清所有 `cx-i-*` 市价/IOC 在途委托与两腿实仓及残腿，保留账本即可回滚。

## 审查问题与闭环清单

| 轮次 / 级别 | 位置 | 问题与处置 |
| --- | --- | --- |
| 首审 P1-1 | `src/crossex/client.ts`, `src/crossex/generic-exec.ts` | `isHarmlessSettledTradeEcho` 缺少协议字段校验与跨笔去重累计封顶。已导出 `paramConflict` 并接入全字段检查、`STRICT_TRADE_ID`、正数 `price` 与限价约束，新增 `onBeforeSettle` 在清空证据前接管 `pendingTrades`，对同号改量/改价/改时、累计超 `settledFirst.filled` 及残缺证据一律 fail-closed，并补齐单期与跨期回归测试。 |
| 首审 P1-2 | `src/crossex/generic-exec.ts` | `recheckAccount()` 覆写 `verifiedChanges = version` 可能在 `!observed` 下吞掉 `readPairMarket()` 期间的 `critical` 推送。已恢复 `const verifiedChanges = accountChanges` 并在 `recheckAccount()` 入口强断 `version !== verifiedChanges`，补齐 `!observed` 推送拦截与外合约 2 次重试耗尽测试。 |
| 首审 P1-3 / P3-1 | `src/crossex/pair.ts`, `src/crossex/generic-exec.ts`, `web/src/crossex/crossex-form.ts` | `genericMarketHedgeIssue` 与 `allowPartialIoc` 仅按 `koreaPair(pair)` 拦截，漏放内置 `bn-koru-bn-ewy-3x` / `bn-koru-okx-ewy-3x` 及自定义名义配比组合。已收紧为 `pair.ratioMode !== 'qty'` 并在入口拦截 `!isTradingPair(pair)`，同步 `refusalHints` 与测试。 |
| 首审 P1-4 | `web/src/crossex/use-crossex.ts` | `getPreview` 一致性校验漏校 `hedgeOrderType`，不一致时预览静默消失。已补齐 `(response.plan.hedgeOrderType ?? 'ioc') !== (estimate.plan.hedgeOrderType ?? 'ioc')` 明确报错与浏览器篡改响应测试。 |
| 首审 P1-5 | `web/src/crossex/use-crossex.ts` | `control('pause' \| 'stop')` 确认弹窗沿用 legacy `usesMarketHedge`，通用市价对冲误显「触发 IOC 对冲」。已改为 `usesAnyMarketHedge(job.plan)` 并补齐浏览器断言。 |
| 首审 P2-1 | `web/src/crossex/CrossExPage.tsx` | 表单平仓按钮误落「平仓」、`!spread` 滑点标签与硬编码 IOC 提示未随通用市价对冲联动。已修正为仅 legacy `usesMarketHedge` 显「平仓」，统一挂单前滑点标签并改用 `spread.hint`，补齐浏览器断言。 |
| 首审 P2-2 | `src/crossex/pair-pricing.ts`, `src/crossex/generic-exec.ts` | BUY 侧市价对冲档位/容量/`orderIM` 未计入滑点冲击上界。已在预试算纳入 `plan.slippageBps`、实发纳入 `min(plan.slippageBps, 50)`，与 `requiredMarginForGenericMarketLeg` 同口径并补测。 |
| 首审 P2-3 | `src/crossex/generic-exec.ts` | `allowPartialIoc` 对 `visibleWithinLimit` 未按步长取整，且 `topWithinLimit` 仅看 `bestPxSecond`。已改为 `down(visibleWithinLimit, step).lt(up(minSecond, step))` 并同时核验 `levelsSecond[0][0]`，补测非整步长与首档越界。 |
| 首审 P2-4 | `test/crossex-generic-market-hedge.test.ts` | 补齐外合约 2 次重试耗尽、`topWithinLimit` 首档越界、`edit-plan`/`resume` 的 `confirmHedgeOrderType` 409 拒绝及条件退出（`plan.exit`）+ 通用市价对冲只减闭环测试。 |
| 首审 P3-2 | `web/src/crossex/CrossExMarket.tsx` | 规则表「单笔市价上限」改用 `!isMarketOrderVenue(q.venue)`（覆盖 Hyperliquid 与只读场所），底部说明对齐通用四所市价对冲。 |
| 复审 P2 / P3 | `test/crossex-generic-market-hedge.test.ts`, `src/crossex/generic-exec.ts` | 补齐 `onBeforeSettle` 跨期 `pendingTrades` 接管回归测试（同号合法/改量、跨期超量、残缺 fail-closed）；首档越界报错改为优先展示实际越界的盘口首档价或空盘提示。 |

## 验收与未覆盖边界（Windows 原生，禁 WSL）

- **已执行并通过**（在变基至 `v0.422.0` 且含复审补强后的最新源码上）：
  - `pnpm check`（TypeScript 全量检查、架构依赖基线、P1-12 与 `#85 P2-1` 前端 409 契约测试 5/5 通过）
  - `pnpm build:web`（Vite 生产构建通过）
  - 单元测试：`test/crossex-generic-market-hedge.test.ts`、`test/crossex-multi-pair.test.ts`、`test/crossex-client.test.ts`、`test/crossex-history.test.ts`、`test/crossex-pricing.test.ts`、`test/crossex-refusal-contract.test.ts`、`test/crossex-r3-hardening.test.ts`、`test/crossex-ws-hedge.test.ts`、`test/crossex-portfolio.test.ts`、`test/crossex-portfolio-adl.test.ts`、`web/test/crossex-form.test.mjs`
  - 浏览器验收（1280 / 390，含无水平溢出与零 CSP/页面异常）：`web/browser/crossex-pairs.test.mjs`、`web/browser/crossex-maker.test.mjs`、`web/browser/crossex-portfolio.test.mjs`
- **未执行 / 交由 CI 或实盘**：
  - 全量 `pnpm test` 与 Linux 平台专项（systemd / POSIX 信号 / 权限）交由本次正式发布触发的主线 CI 与发布工作流覆盖。
  - `GATE` / `OKX` / `BYBIT` 通用 `MARKET/IOC` 实盘回显（L233）与 `RISK_CHECK_MARKET_FORBIDDEN` 未直连实盘账户测试，已登记于 [docs/live-results.md](../live-results.md) 第 56 项，待用户升级后以最小量核实；本次未部署服务器。
