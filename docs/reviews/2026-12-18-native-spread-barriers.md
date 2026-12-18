# 原生跨所开平仓路径清理非安全阻塞门槛

2026-12-18，R3。前版为 `c697500a`（v0.316.0，已核实正式版与全部 8 项签名附件就绪）。回退前先停止在途规则并核实两所委托与实际仓位，保留原账本、配置与未决标记，直接切回 `v0.316.0`。无 SQLite 表结构或 `records.ts` 持久化结构变更；旧版若读到新增结束码 `native_pre_send` 会按未知结束码保守转 `review`（fail-closed），不会误续单。

## 范围与审查

- 首轮独立审查区间：`c697500a..46ec5e97`（涵盖 `docs/native-spread.md`、`src/connector.ts`、`src/live/{public-books,gate-market,variational}.ts`、`src/legs/{pair-policy,executor}.ts`、`src/native-spread/{order-policy,execution,executor-runtime,rules}.ts` 及对应单测与替身）。
- 审查方式：由隔离上下文的高深度只读子代理（不接收作者结论与自评）按 `docs/code-review.md` 与 `.claude/agents/r3-reviewer.md` 逐项核查，实际查阅 `LESSONS.md` 条目：L039、L049、L054、L063、L084、L089、L091、L092、L093、L095、L100、L205、L207、L208、L212、L226、L227、L228、L229、L231。
- 已核实边界：
  1. `order-policy.ts:checkInstrument` 仍严格拦停 `contractSize`、`assetClass`、Gate 乘数（`quantityStep`）及首腿 `quantityStep` 变化（`native_instrument`）；仅对无害目录刷新按当前实际委托量校验数量/价格步长及开仓 `minNotional`（平仓继续跳过），Gate 延迟对冲 `basisOnly: true` 仍校验乘数与身份。
  2. `rules.ts` 的 `liveTimedGrids` 仅驻留内存并在 `end()`/`review()`/`close()` 清理，不改动落盘 `rule.timedGrid`；`timedBatchQuantity` 与 `reconcile` 均保留 L227 基线不可拆余量转 `review`；`timedVarBound` 泛化至全部 Variational 首腿自动规则后仍守住价差与滑点双界；`executor-runtime.ts` 的梯度与分时预览重算严格限制最多 2 次且 `step` 变化立即拒绝。
  3. `executor.ts` 与 `variational.ts` 仅对确认零发单的瞬态拒绝标记 `pre_send_transient` / `native_pre_send`；账户绑定/会话/凭证变化、`StatsRejectionError`、`quantityStep` 不匹配、外部改仓、分时 `native_non_ioc` 及未标明价格原因的交易所拒单均维持原安全红线转 `review` 或 `attention`。
  4. `public-books.ts`（Binance `/fapi/v1/depth?limit=5`，校验非空、排序与非交叉，取 `E ?? T`）与 `gate-market.ts`（`current ?? update`）未放宽 L100 10 秒时效或 1500ms 跨所同窗约束。

## 发现与处置

首审结果：**P0 = 0，P1 = 0，P2 = 2，P3 = 0**。两项 P2 均已在 `1b77873b`（仅改文档与测试，未动生产源码）闭环：

| 级别与编号 | 发现与影响 | 处置与验证 |
| --- | --- | --- |
| P2-1 | `docs/native-spread.md:3,14` 所写回退基线 `v0.315.0` 落后于已发布的 `origin/main`（`v0.316.0`），按旧基线回退会连带回退 `v0.316.0` 的 CrossEx 常驻 WS | 核实 `v0.316.0` 正式版及全部 8 项签名附件就绪后，在 `1b77873b` 更新回退基线为 `v0.316.0` |
| P2-2 | `timed` 预览期 `quantity_range`/`min_notional` 自动重算及 `step` 变更拒绝、`ladder` 预览 `min_notional` 重算、`longVenue === 'variational'` 金额梯度保护价及 `rules.ts` 轮询 `preview_invalid`/`preview_generation`/`shutting_down` 瞬态保持缺少直接回归用例 | 在 `1b77873b` 分别于 `test/native-spread-timed.test.ts`、`test/native-spread-ladder.test.ts`、`test/native-spread.test.ts` 补齐定向回归断言并通过实跑 |

## 验收与未覆盖范围

- **已运行（Windows 原生，Node v24 / pnpm 11.25.0，未用 WSL）**：
  - `46ec5e97` 基线：`pnpm check`（通过）；13 项核心单测 `test/{live-binance,live-gate,variational-send-fence,native-spread,native-spread-timed,native-spread-ladder,native-spread-strategy,native-spread-clock,phase2,dual-leg-market-reader,native-spread-details,native-spread-hyperliquid,native-spread-venues}.test.ts`（全部通过）；受替身改动波及的 `test/{config-retired-pairs,goldoil-instruments,oil-pnl,oil-pushed,market-continuity}.test.ts`（全部通过）；原生跨版本回滚矩阵 `node scripts/test-native-rollback.ts`（7/7 与 4/4 全部通过）。
  - `1b77873b` P2 补齐：`pnpm check`（通过）；`pnpm build:web`（通过）；`test/{native-spread,native-spread-timed,native-spread-ladder}.test.ts`（全部通过）；`git diff --cached --check`（通过）。
- **未运行**：
  - Windows 上因目录 `fsync`/`flock` 平台限制跳过的 Linux 专属用例（`test/live-canary.test.ts`、`test/live-wiring.test.ts`、`test/oil.test.ts`）及全量 `pnpm test`，由发布提交的主线 Ubuntu CI（`ci.yml`）覆盖并把关。
  - 无前端页面改动，未另跑浏览器验收。
  - 未使用真实账户与实盘交易所接口验证，未部署服务器。
