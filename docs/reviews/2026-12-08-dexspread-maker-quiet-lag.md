# 审查记录：预测挂单静默盘口新鲜度与 Entropy 真实滞后口径修复

- **日期**：2026-12-08
- **等级**：R2（预测挂单观察盘信号门禁与行情新鲜度判定，不涉及实盘下单、凭据鉴权、库结构变更或部署脚本）
- **审查方式**：独立只读首轮审查（轻量高速档）→ 修复 P1/P2-1 → 独立只读二轮增量复审（轻量高速档）通过
- **回滚版本**：`v0.219.3`（`c5637b57`）
- **改动文件**：
  - `src/varlighter/feeds.ts`（`LighterStream.segmentAliveAt`）
  - `src/varlighter/maker-signal.ts`（`effectiveFreshAt`、`computeEntropyLagMs`、`evaluateMakerSignal`）
  - `src/varlighter/maker-paper.ts`（`MakerPairMarketContext`、`stepMarkouts`、`booksReadyForUnwind`、`evaluateMakerSignal` 调用）
  - `src/varlighter/maker-engine.ts`（`contextOf` 存活证明与 Binance 断流 fail-closed、`view` 真实滞后与缺失阻塞展示）
  - `docs/dexspread.md`（第 66.3 节口径回填）
  - `test/dex-maker-signal.test.ts`、`test/dex-maker-paper.test.ts`、`test/varlighter.test.ts`

## 问题与处置

### 首轮审查结论（存在 1 个 P1、2 个 P2）

- **[P1][已修复并复审闭环] Binance 断流后 `maker-engine.ts` 回退 `sim.binanceSnapshot()` 导致 `maxQuoteAgeSec` 内未立即 fail-closed**
  - **位置**：`src/varlighter/maker-engine.ts:472-486`、`648`
  - **处置**：移除 `else` 中的 `sim.binanceSnapshot` 回退，当 `options.binanceFeed.top(bSym, nowMs)` 无有效报价时保持 `binanceFeature = null` 与 `binanceStreamAliveAt = null`，并在 `view()` 中显式输出 `'Binance 领先流未就绪或过期'`；在 `test/dex-maker-paper.test.ts` 新增断流 100ms 内立刻全撤与阻塞展示断言。

- **[P2][已修复并复审闭环] 失败路径测试缺口**
  - **位置**：`test/dex-maker-paper.test.ts`、`test/dex-maker-signal.test.ts`
  - **处置**：补齐 Binance 断流立刻撤单、静默健康盘口 vs 断流下的 Markout 采样与 L084 紧急减险平仓、`computeEntropyLagMs` 缺失 `medianLagMs` 回退及负滞后时钟偏差不误拦测试。

- **[P2][登记留痕] `LighterStream` 未加 3 秒空闲保活 ping**
  - **位置**：`src/varlighter/feeds.ts:476-481, 561-565`
  - **说明**：`LighterStream` 已有 `market_stats/all` 约每秒推送；若全流静默超过 5 秒，`segmentAliveAt` 按 `LIVE_SLACK_MS = 5_000` 返回 `null` 属保守 fail-closed（不会放行陈旧盘口）。本次不改动 Lighter WS ping 节奏，后续如 RH 实测出现全流静默超 5 秒再单批补齐。

### 二轮增量复审结论

- **结论**：通过（P0: 0，P1: 0，P2-1 已闭环，P2-2 已登记，无回归）。

## 已运行与未运行

- **已运行**：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - `node --test --test-reporter=dot test/dex-maker-signal.test.ts test/dex-maker-paper.test.ts test/varlighter.test.ts`（全部通过）
- **未运行**：
  - 全量 `pnpm test` 与 Linux 平台相关安装/systemd 验收（本机 Windows，交由主线 CI 在 Ubuntu runner 上完整验证）。
