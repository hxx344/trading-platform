# 审查记录：预测挂单配对自适应参数与成交量核心优化

- **日期**：2026-12-08
- **等级**：R2（M1 观察模式模拟盘自适应调参、信号核算、撮合口径修复与只读 MCP/页面更新，不涉及实盘签名下单、凭据鉴权、SQLite 表结构或部署脚本）
- **审查方式**：独立只读首轮审查（轻量高速档）→ 修复 1 P1 + 3 P2 + 1 P3 → 独立只读二轮增量复审（轻量高速档）通过
- **回滚版本**：`v0.220.0`（`f3ab8e32`）
- **改动文件**：
  - 新增：`src/varlighter/maker-adaptive.ts`
  - 后端：`src/varlighter/maker-types.ts`、`src/varlighter/maker-signal.ts`、`src/varlighter/maker-paper.ts`、`src/varlighter/maker-engine.ts`、`src/varlighter/views.ts`、`tools/mcp/readonly.ts`
  - 前端与替身：`web/src/varlighter/varlighter-maker-form.ts`、`web/src/varlighter/VarLighterMaker.tsx`、`web/src/varlighter/varlighter.css`、`scripts/dev-varlighter.ts`
  - 文档与测试：`docs/dexspread.md`、`test/dex-maker-signal.test.ts`、`test/dex-maker-paper.test.ts`、`test/mcp-readonly.test.ts`、`web/test/varlighter-maker-form.test.mjs`、`web/browser/varlighter-maker.test.mjs`

## 问题与处置

### 首轮审查结论（1 个 P1、3 个 P2、1 个 P3）

- **[P1][已修复并复审闭环] `maker-engine.ts` `view()` 调用 `sim.updateBasis` 缺少盘口新鲜度门禁**
  - **位置**：`src/varlighter/maker-engine.ts:606-619`
  - **处置**：在 `view()` 引入 `effectiveFreshAt`，按 `maxAgeMs = cfg.limits.maxQuoteAgeSec * 1_000` 校验 `ctx.binanceFeature`、`ctx.entropyDepth`、`ctx.lighterDepth` 后再调用 `sim.updateBasis`，移除未校时效的 `entTop`/`hedgeTop` 写入，并在 `test/dex-maker-paper.test.ts` 补齐陈旧盘口不污染基差测试。

- **[P2-1][已修复并复审闭环] Binance 断流期间 `observeAdaptive` 以 `velShortBps: 0` 衰减波动率 EWMA**
  - **位置**：`src/varlighter/maker-paper.ts:425`、`src/varlighter/maker-adaptive.ts:226-229`
  - **处置**：将 `MakerAdaptiveObservation.velShortBps` 改为 `number | null`，`!bFresh` 时传 `null` 并跳过 `velSqEwma` 更新，保持恢复初期波动率估值稳定。

- **[P2-2][已修复并复审闭环] 候选列表自适应徽章未区分「待保存」与「后端已启用」**
  - **位置**：`web/src/varlighter/VarLighterMaker.tsx:498-502`
  - **处置**：同步校验 `cand.adaptive?.enabled`，草稿勾选未保存时展示 `待保存`（`tone="warn"`），与右侧编辑器保持一致。

- **[P2-3][已修复并复审闭环] 边界与失败路径测试缺口**
  - **位置**：`test/dex-maker-signal.test.ts`、`test/dex-maker-paper.test.ts`
  - **处置**：补齐 `basisEL` 减仓对称性与 `±30 bps` 限幅、超 5s EMA + `MAX_STEP` 限速与手动风控项热更新缓存失效、以及超期盘口不污染基差与不衰减波动率的完整断言。

- **[P3][已修复并复审闭环] CSS 未定义令牌 `--sky`**
  - **位置**：`web/src/varlighter/varlighter.css:582`
  - **处置**：改为项目既有设计令牌 `var(--accent)`。

### 二轮增量复审结论

- **结论**：通过（P0: 0，P1: 0，P2: 0，P3: 0，全部 5 项均已确认闭环，无新引入回归）。

## 已运行与未运行

- **已运行（Windows 原生环境）**：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - `node --test --test-reporter=dot test/dex-maker-signal.test.ts test/dex-maker-paper.test.ts test/mcp-readonly.test.ts web/test/varlighter-maker-form.test.mjs`（全部通过）
  - `node --test --test-reporter=dot web/browser/varlighter-maker.test.mjs`（1280×800 与 390×844 真实无头 Chrome + CSP 零溢出、零内联 `style=`、自适应开关保存验收通过）
- **未运行**：
  - 全量 `pnpm test` 与 Linux 平台 `install.sh` / `systemd` 验收（本机 Windows，交由主线 CI 在 Ubuntu runner 上完整验证）。
