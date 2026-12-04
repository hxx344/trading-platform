# Entropy 130% 返佣口径（T3 自返 80% + 推荐人 T4 全返 50%）与负净费率审查记录

- 日期：2026-12-04
- 分级：R3（修改实盘手续费/返佣入账口径使净手续费转负、放宽剥头皮回测 `feeBps` 下限及影响 `dailyLossUsd` 所依赖的 `dayNetUsd` 统计）
- 基线提交：`e00fc2b`（`v0.175.0`）
- 回滚版本：`v0.175.0`
- 目标版本：`v0.176.0`
- 设计参考：[dexspread.md](../dexspread.md)（第 60 节）、[frontend.md](../frontend.md)

## 变更范围

- 后端核心：`src/varlighter/entropy-cost.ts`、`src/varlighter/views.ts`、`src/varlighter/scalp-live.ts`、`src/varlighter/scalp.ts`、`src/varlighter/engine.ts`
- 只读 MCP：`tools/mcp/readonly.ts`
- 前端与预览：`web/src/varlighter/varlighter-form.ts`、`web/src/varlighter/varlighter-scalp-form.ts`、`web/src/varlighter/VarLighterScalp.tsx`、`web/src/varlighter/VarLighterLive.tsx`、`web/src/varlighter/VarLighterDetail.tsx`、`scripts/dev-varlighter.ts`
- 测试与文档：`test/dex-entropy-cost.test.ts`、`test/dex-scalp-live.test.ts`、`test/dex-scalp.test.ts`、`test/mcp-readonly.test.ts`、`web/test/varlighter-scalp-form.test.mjs`、`web/test/varlighter-form.test.mjs`、`docs/dexspread.md`、`docs/frontend.md`、`docs/mcp.md`、`docs/live-results.md`、本文件

## 独立审查轮次

### 第 1 轮（独立只读子代理，覆盖全部 7 个 R3 维度）

- 结果：**PASS**（P0 `0` / P1 `0` / P2 `4` / P3 `2`）。
- **P2-1**：`src/varlighter/scalp-live.ts` `dailyLossUsd` 延续按返佣后 `dayNetUsd` 判定，在 130% 负净费率下若出现小额毛亏高频刷量或推荐人停返，账面 `dayNetUsd` 可能滞后于交易所实时 USDC 现金回撤（已有 `avail * 0.95` 保证金闸门兜底）。
  - 处置：**已登记并明示取舍**。为避免靠返佣盈利的剥头皮策略被返前 USDC 支出误熔断，本版维持 `dayNetUsd` 口径不变，并在 [dexspread.md](../dexspread.md) 第 60.1 节与 [live-results.md](../live-results.md) 显式登记延迟返佣现金流观察项。
- **P2-2**：`web/src/varlighter/VarLighterDetail.tsx:317` 剥头皮回测 `feeBps` 输入框仍固定 `inputMode="decimal"`，iOS Safari 窄屏软键盘无负号键。
  - 处置：**已修**。改为 `inputMode={field.min < 0 ? 'text' : 'decimal'}`，与 `VarLighterArb.tsx` / `VarLighterLive.tsx` 保持一致。
- **P2-3**：新增的 `SymbolView.scalpFeeBps` 在 `test/dex-scalp-live.test.ts` 缺少后端单测断言。
  - 处置：**已修**。在 `test/dex-scalp-live.test.ts` 补齐目录回退 `-0.27`、Growth 快照 `-0.2592`、非 Growth 快照 `-2.592` 及无剥头皮关联配对省略该字段四类断言。
- **P2-4**：模块文档（`docs/dexspread.md`、`docs/frontend.md`、`docs/mcp.md`、`docs/live-results.md`）与本审查记录尚未同步更新至 130% 口径。
  - 处置：**已修**。全部文档与审查记录已同步回填并注明回滚版本 `v0.175.0`。
- **P3-1 / P3-2**：顺手更新 `varlighter-scalp-form.ts` 与 `scalp.ts` 两处旧口径示例注释；`VarLighterLive.tsx` 防御兜底字面量保留无害。

## 验证记录

- 类型检查：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过。
- 前端构建：`pnpm build:web` 通过。
- 组件隔离：`node deploy/component-digests.mjs .` 通过（已清理临时 `.*-sha256` 文件），`test/architecture.test.ts` 通过，执行面零改动。
- 定向单测（Windows 本机）：`test/dex-entropy-cost.test.ts`、`test/dex-scalp-live.test.ts`、`test/dex-scalp.test.ts`、`test/mcp-readonly.test.ts`、`test/read-redact.test.ts`、`test/architecture.test.ts`、`test/varlighter.test.ts`、`web/test/varlighter-scalp-form.test.mjs`、`web/test/varlighter-form.test.mjs` 全部通过（含 P2-2/P2-3 补强后复跑）。
- 浏览器双视口验收（`node scripts/dev-varlighter.ts --port 4745`，`1280×800` 与 `390×844`）：`#/varlighter/scalp`、`#/varlighter/ready` 与 `#/varlighter/detail/lighter:NVDA|entropy:NVDA` 均通过 130% 返佣拆项、负净手续费、负净费率预填与回测验收，两视口零整页横向溢出、零内联 `style=`、零 console/pageerror/CSP 报错。
- 未在 Windows 本地执行：全套 `pnpm test` 与 Linux 平台安装/systemd 验收（交由 Linux CI 主线门禁验证）；生产服务器双周自领 HYPE（80%）与推荐人 T4 全返（50%）实领对账及延迟返佣现金流观察（已登记 [live-results.md](../live-results.md)）。
