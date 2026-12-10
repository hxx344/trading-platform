# 期权 AI 提案多组并发持仓与按组平仓审查记录

- 日期：2026-12-10
- 功能基线：`7fb4796a`（`feat(options): 支持期权 AI 提案多组并发持仓与按组平仓`，原开发基线 `11f41b28`，已无冲突变基至 `v0.252.2` 主线 `dbea211d`）；首轮修复：`6bd7eaca`（原 `c7bcd4b0`）
- 范围：`dbea211d..6bd7eaca`，覆盖 `src/options/engine.ts`、`src/options/ai-schema.ts`、`src/options/ai-context.ts`、`src/options/ai-service.ts`、`src/service/options.ts`、`src/service/daily-report-wiring.ts`、`web/src/options-types.ts`、`web/src/options-ai-types.ts`、`web/src/options-form.ts`、`web/src/options-ai-form.ts`、`web/src/OptionsPage.tsx`、`web/src/OptionsAi.tsx`、`web/src/styles.css`、单元测试、浏览器测试及 `docs/options.md`
- 等级：R3（改动期权跟踪持仓结构 `trackedGroups`、并发开仓重叠合约拦截、按组平仓与退役对账、AI 提案结构与页面确认入口）
- 审查方式：作者自审；高深度独立 R3 首轮审查；修复后新开只读子代理二轮增量复审
- 回滚版本：`v0.252.2`。确认无进行中或待人工核对任务且剩余跟踪持仓不超过 1 组后，执行 `sudo bash install.sh --version v0.252.2` 即可回滚，无需修改配置或数据库；旧版本忽略 `trackedGroups` 与 `closeGroupId` 并沿用 `tracked` 投影。

## 结论

P0、P1、P2、P3 均为 0，达到 R3 合并门槛。二轮增量复审确认首轮提出的 2 项 P1 与 3 项 P2 问题全部闭环，未引入新回归。

## 首轮问题与处理（`0fc74fe5..11f41b28`）

| 级别 | 问题 | 处理与证据 |
| --- | --- | --- |
| P1 | `src/options/engine.ts` `retireClosedPositions` 未对逐腿 `client.closedPositions` 与坏行校验加 `try/catch`，前一组报错会中止整轮循环并阻断后续健康组退役 | 为单腿读取与字段校验加 `try/catch`，异常记入 `groupErrors` 后继续核对其他组，`signal.aborted` 时安全跳出循环保留已收集证据；健康组完成二次确认落盘后再抛出 `groupErrors`，不静默吞错。二轮复审确认闭环 |
| P1 | `src/options/engine.ts` `startTask` 并发加开第二组时无条件覆盖已有 `pmBaseline`，空仓开仓零成交失败时临时基线未清零 | 仅在 `!hasAnyTracked() || state.pmBaseline === null` 时读取并写入 `pmBaseline`；`finishTask` 在开仓任务以 `failed` / `stopped` 结束且 `!hasAnyTracked()` 时清空 `pmBaseline`。二轮复审确认闭环 |
| P2 | `src/options/engine.ts` `closeSnapshot` 校验 `requestedGroupId` 未用 `Object.hasOwn`，原型键如 `"constructor"` 可穿过校验 | 改用 `Object.hasOwn(state.trackedGroups, requestedGroupId)`，非法原型键统一返回 `409 group_not_found`。二轮复审确认闭环 |
| P2 | `src/options/ai-service.ts` `buildTrackedGroupContexts` 仅按 `symbol` 匹配交易所持仓，未区分 `side` | 改为按 `${symbol}|${side}` 匹配，防止同合约反向持仓串用均价、标记价与浮盈。二轮复审确认闭环 |
| P2 | 缺少上述 5 类 R3 失败路径与边界回归测试 | 在 `test/options-custom.test.ts` 与 `test/options-ai-service.test.ts` 补齐 8 类失败路径与边界用例（空仓开仓失败清基线、并发加开保留基线、`startTask` 重叠竞态、原型键拒绝、多组重启 `reconcileOnce` 归属、多组退役故障隔离、`closeGroupId='all'` 末组失败 `reopenUnfilled`、反向持仓不串用浮盈）。二轮复审确认无走过场断言 |

## 已运行与未运行

- 已运行：
  - `pnpm check`：通过（变基后复验通过）。
  - `pnpm build:web`：通过（变基后复验通过）。
  - 13 份期权与日报定向单元测试（`test/options-custom.test.ts`、`test/options-ai-context.test.ts`、`test/options-ai-service.test.ts`、`test/options-ai-reopen.test.ts`、`test/options-ai-http.test.ts`、`test/options-form.test.ts`、`test/options-ai-form.test.ts`、`test/options-performance.test.ts`、`test/options.test.ts`、`test/options-m50.test.ts`、`test/options-rfq.test.ts`、`test/options-taker-boundary.test.ts`、`test/daily-report-wiring.test.ts`）：全部通过。
  - 浏览器自动化验收：`node --test web/browser/options-ai-multi-group.test.mjs`（2/2 通过，覆盖 1280px 与 390px、多组展示、并发开仓、按组平仓、`close=all` 逐组确认、零页面异常/CSP 违规/横向溢出）与 `node --test web/browser/options-taker.test.mjs`（3/3 通过）。
  - `git diff --check`：通过。
- 未运行与待实测：
  - 本机 Windows 未跑全量 `pnpm test` 与 Linux `install.sh` / systemd 验收，推送后交由 GitHub Actions `ci.yml` 覆盖。
  - 未在真实 Bybit 账户执行多组并发实盘开平仓，待用户在生产账户上按 `docs/live-results.md` 核实。
