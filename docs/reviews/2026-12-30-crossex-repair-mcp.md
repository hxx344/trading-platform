# CrossEx 残腿自动修复、通用双腿一键平衡与只读 MCP 诊断审查记录（2026-12-30）

- **范围**：`origin/main`（`f8c04d47` / `v0.419.0`）起，分支 `feat/crossex-repair-mcp`（工作树 `D:\trading-platform-cx-repair-mcp`）
  - 功能基线提交 `R1_SHA`：`23105d40`
  - 修复增量提交 `FIX1_SHA`：`e75082ca`
  - 复审后 1 行修复 `FIX2_SHA`：修复 `src/crossex/generic-exec.ts` `coinMissing` 在 `makerLeg === 'B'` 时的腿规则映射（`firstLeg.symbol` → `pair.legA.symbol`）
- **定级与审查方式**：R3（任务一涉及残腿自动补齐/回退、首轮对冲守卫与通用双腿一键平衡）+ R2（任务二涉及只读令牌白名单、本地零外网历史与 L215 脱敏）。隔离作者上下文执行首轮只读高深度审查（`23105d40`），修复后新开只读子代理执行增量复审（`23105d40..e75082ca`）。
- **回滚版本**：`v0.419.0`（`f8c04d47`）。无 SQLite 表结构变更；回滚前暂停任务并按原号核清在途委托与残腿，保留账本即可直接回退。

## 首轮审查与闭环清单

| 级别 | 位置 | 问题与处置 |
| --- | --- | --- |
| P1 | `src/crossex/generic-exec.ts` | `recheckAccount()` 未重验 `fxSecond`/双腿风险与保证金币种，`checkSecondLegRisk` 复用旧汇率。已在 `e75082ca` 独立保留 `hedgeMeta`、核验双腿杠杆/上限/`peerPositionsBySymbol`/`risks`/`fxChanged`/`coinMissing`，并在 `checkSecondLegRisk` 实时读取 `acc.assetPrices`；复审抓出 `coinMissing` 误用 `firstLeg.symbol`（当 `makerLeg === 'B'` 会对调两腿规则），已在 `FIX2_SHA` 修正为 `pair.legA.symbol`。 |
| P1 | `test/crossex-multi-pair.test.ts` | 补齐通用一键平衡 `hedge`（保证金不足/L205 拒单与释放/杠杆变化/正常补齐）、1:3 配比 `residualInfoForPair`、`HYPERLIQUID` `IOC`（收紧深度拒单/零成交保 `genericRepair`/拒单/部分成交/回执不明保留原号）以及 `runAutoResume`（`partial_reduced` 后不误累 `tries` 与 `repair_slices_exhausted` 立即放弃）端到端测试。 |
| P2 | `src/crossex/generic-exec.ts`, `src/crossex/service.ts` | `samePairPositionIdentity` 对非零持仓缺身份改为 fail-closed；`service.ts` 严格比较 `view.account.positionVersion !== account.positionVersion`。已闭环。 |
| P2 | `src/crossex/service.ts`, `src/crossex/generic-exec.ts` | 手动 `IOC` 一键平衡确认阶段按 `actualLimit` 重算可成交深度；零成交手动平衡单保留 `job.genericRepair`。已闭环。 |
| P2 | `src/crossex/generic-exec.ts`, `src/crossex/auto-resume.ts` | 分片耗尽抛出 `repair_slices_exhausted`，`auto-resume.ts` 立即 `giveUp`；`inRollback`（`reduced > 0`）锁定 `reduce=true`。已闭环。 |
| P2 | `src/read-redact.ts`, `test/read-token.test.ts` | `CROSSEX_ORDER_TEXT` 补齐 `cx-adl-<uuid>` 脱敏并补测。已闭环。 |
| P2 | `src/crossex/history.ts`, `src/read-projections.ts`, `tools/mcp/readonly.ts` | `view=all` 输出 `ordersTotal`/`pairsTotal` 并半预算裁剪 `pairs` 防饿死 `orders`。已闭环。 |
| P2 | `test/mcp-readonly.test.ts` | 裁剪字节断言收紧为 `<= 90 * 1024` 并核对 `ordersShown`/`ordersTrimmedForSize`。已闭环。 |
| P3 | `docs/crossex.md`, `docs/mcp.md`, `src/crossex/generic-exec.ts` | 对齐改动文件清单、注明 MCP 侧 `limit` 为 `10..100`、`isHarmlessGenericCloseAssetPush` 严格校验大写币种。`balanceBarrier` 补充 `ledgerBlocked` 提示留作后续展示优化。 |

## 复审结论与合并门槛

- P0：0；P1：0；P2：全部已修复（含复审发现的 `coinMissing` `makerLeg === 'B'` 取腿修正）。
- **已运行（Windows 原生，禁 WSL）**：`pnpm check`、`pnpm build:web`、`test/architecture.test.ts`、`test/crossex-portfolio-adl.test.ts`、`test/crossex-multi-pair.test.ts`、`test/crossex-auto-resume.test.ts`、`test/crossex-generic-recovery-speed.test.ts`、`test/crossex-r3-hardening.test.ts`、`test/crossex-history.test.ts`、`test/crossex-portfolio.test.ts`、`test/crossex-client.test.ts`、`test/crossex-execution.test.ts`、`test/read-token.test.ts`、`test/mcp-readonly.test.ts`、`web/test/crossex-form.test.mjs`、`web/browser/crossex-balance.test.mjs`（1280/390 含 MAGMA 1:1 通用一键平衡）。
- **未运行**：真实交易所账户下单验收、服务器部署（交由发布后主线 CI 全量回归及用户自行更新服务器）。

## v0.420.1 CI 修复补充（`dbbf6a37` → `v0.420.1`）

- `v0.420.0`（`dbbf6a37`）主线 CI（`52610528297`）拦截到两处兼容问题，已按最小修复闭环并重新发版 `v0.420.1`（不移动已推送标签 `v0.420.0`）：
  - `src/read-projections.ts`：移除对 `src/crossex/pair.ts` 的运行时导入（改用 `src/vendor/decimal.mjs` 内联 `formatPairKey`，与 `pairKey` 精度 64 口径一致），满足 `test/architecture.test.ts` 对 `src/http.ts` 公用能力边界的约束。
  - `test/crossex-portfolio-adl.test.ts`：按新语义更新 7 条旧断言与夹具——残腿补齐统一为 `IOC`（非 `FOK`）；深度不足用例改为低于步长可成交量的 `0.09`；移除已被取消的开仓 `spreadBps` 硬卡断言；仅对首轮 `cx-i-` 对冲模拟部分成交 `3`（不误截获后续修复 `cx-i-`）；在测试夹具 `account()` 补齐基线 `positionVersion: 'fixture-v1'` 以匹配生产 `client.ts` 与 L205 fail-closed 要求（未放宽 `samePairPositionIdentity`）。
- 复核级别：R2 边界/测试修正（未改动生产交易风控语义），自审并重跑 `pnpm check`、`test/architecture.test.ts`、`test/read-token.test.ts`、`test/mcp-readonly.test.ts` 与 `test/crossex-portfolio-adl.test.ts` 全绿；回滚版本仍为 `v0.419.0`（`f8c04d47`）。
