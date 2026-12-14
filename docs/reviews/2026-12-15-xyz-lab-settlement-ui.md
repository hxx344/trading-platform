# 研究室实盘面板平仓待结清告警、持仓徽章守卫与冻结遥测识别（R2）

## 范围与回退

基于基线 `v0.284.0`（`58a23bf7`），仅改平台前端、浏览器回归测试与文档（`web/src/XyzLabPage.tsx`、`web/browser/xyz-lab.test.mjs`、`docs/frontend.md`、`docs/dexspread.md`），外加本审查记录。不改动独立原型仓库 `xyz-io-lab`，不修改 `src/service/xyz-lab.ts` 或 `/api/xyz-lab` 只读鉴权与协议白名单，无配置、数据库或 systemd 单元变更。回滚版本 **`v0.284.0`**（`58a23bf7`）。说明见 [frontend.md](../frontend.md) 与 [dexspread.md](../dexspread.md) 第 91 节。

## 独立审查与处理记录

### 首轮独立只读审查（`origin/main..6da5a7ba`，`flash` 只读子代理，结论：PASS）

独立只读子代理按 `docs/code-review.md` 核查全部状态机组合、不确定态与归零边界、冻结遥测圆周时间计算、`ShadowPanel` 同类检查、CSP/只读边界及新增测试与文档。首轮结果：**P0：0，P1：0，P2：1，P3：1**（满足 R2 合并门槛）。

- **已顺手闭环的 P2 / P3 建议**：
  1. `[P2] web/browser/xyz-lab.test.mjs`：补充子场景 `5b`，在 `ladderMetrics: null` 下分别验证整点跨界（`16:00:05` 配合 `minsToSettle = 0.1`，圆周偏差约 `0.18` 分钟 ≤ 2 分钟）不误报冻结，以及 `15:30:00` 配合 `minsToSettle = 10.5` 仅凭 `minsToSettleDiverged` 独立触发「上次决策距整点 10.5 分钟（决策未更新）」。
  2. `[P3] docs/frontend.md` 与 `docs/dexspread.md`：明确区分 `decisionFrozen`（4 项条件，控制 `minsToSettle` 冻结标注）与 `gateBlocksStale`（前 3 项条件，控制 `topGateBlocks` 5 分钟窗口冻结标注）。

## 验证

- **已运行（Windows 原生，最终代码状态）**：
  - `pnpm check`：通过（0 TS 错误）。
  - `pnpm build:web`：通过（`web/src/XyzLabPage.tsx` 审查前后未再改动）。
  - `node --test --test-reporter=dot test/xyz-lab.test.ts`：13/13 通过。
  - `node --test web/browser/xyz-lab.test.mjs`：12/12 通过（无头 Chrome `1280×800` 与 `390×844` 双视口，含 P2 新增子场景 `5b`，零操作按钮、零内联 `[style]`、零横向溢出）。
- **未运行（交由分支与主线 GitHub CI / 线上核实）**：
  - `pnpm test` 全量套件（Windows 按约定在 GitHub Actions Linux CI 中验证）。
  - 生产服务器实时 `127.0.0.1:18745/v1/ladder` 与 `/v1/metrics`（已通过与线上截图完全一致的浏览器替身用例覆盖）。
