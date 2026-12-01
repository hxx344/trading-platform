# DEX 价差自适应示波器悬停参数说明修复审查

2026-12-02，R2（修复 `#/varlighter/arb` 鼠标悬停下方自适应示波器图表时「参数合成能量拆解」下方文字说明消失及图表跳动的问题：统一 `formatAdaptiveReasons` 供后端实时快照与前端历史悬停共用，为 `AdaptiveBreakdown` / `ArbHistoryPoint` 补充 7 个轻量可选诊断字段，受阻态去重并固定桌面端 `.vl-arb-formula .vl-arb-reasons` 最小高度）。基线 `649d6f2`（`v0.144.0`），目标发布 `v0.144.1`，回滚版本 `v0.144.0`（未改动实盘下单状态机、风控阈值、SQLite 表结构或配置存储格式，可直接无损回退 `v0.144.0`）。

范围（相对 `649d6f2` / `origin/main`）：

- 后端只读计算与历史结构：`src/varlighter/{arb-adaptive,arb-history}.ts`
- 前端示波器与样式：`web/src/varlighter/{varlighter-arb-viz.ts,ArbAdaptivePanel.tsx,varlighter.css}`
- 单测与文档：`test/dex-arb-adaptive.test.ts`、`web/test/varlighter-arb-viz.test.mjs`、[dexspread.md](../dexspread.md) 第 39 节、[frontend.md](../frontend.md)、本审查记录

独立只读审查（`research` 子代理，上下文隔离）：结论为 **`0 P0 / 0 P1 / 0 P2 / 3 P3`**（无阻断合并问题）。

已核实的核心内容：

- **单源与前后端一致（D1/D2）**：实时快照 `computeAdaptiveParams` 与悬停路径 `resolveArbHudState` 共用同一纯函数 `formatAdaptiveReasons`，按当前命中单历史点还原全部说明文案，绝不混拼 `current.reasons`；`breakdown === null` 受阻态不输出占位数据或重复 `blockedReason`，`clipUsd < minFloor` 但拆解存在时保留拆解与说明且不含 `blockedReason`。
- **向后兼容与体积边界（D1/D3/D5）**：7 个新增诊断字段均为可选；缺失时前端仅展示可得项而不臆测未下发状态；`arb-adaptive.ts` 依赖链零 Node 专属 API，前端打包隔离；`points=360` 满配完整 `ArbHistoryView` 序列化体积远低于 512 KiB `READ_TOKEN_MAX_BYTES`；零内联 `style=` / `<style>`，样式最小高度限定在 `.vl-arb-formula .vl-arb-reasons` 且移动端归零。

P3 建议处理：

1. `[P3] src/varlighter/arb-adaptive.ts` `impact1kBps` 原始值在 `(2.0, 2.05)` bps 区间内四舍五入至 `2.0` 后不输出缩量提示：维持现状，保持能量条数值与实时/悬停说明三者一致，不引入额外歧义。
2. `[P3] test/dex-arb-adaptive.test.ts` 与 `web/test/varlighter-arb-viz.test.mjs` 缺少 `fillRatePct` 后端往返、完整 `ArbHistoryView` 封套字节预算与显式 `minNetBps` 下 `floorShares` 边界断言：**已补**。
3. `[P3] docs/frontend.md` 与审查记录未写明回滚版本 `v0.144.0`：**已补**。

已运行：

- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过。
- `pnpm build:web`：通过（Vite 构建产物产出正常）。
- `node --test --test-reporter=dot test/dex-arb-adaptive.test.ts test/dex-service.test.ts web/test/varlighter-arb-viz.test.mjs web/test/varlighter-arb-form.test.mjs web/test/svg-plot-geometry.test.mjs`：通过。
- 本地双视口浏览器验收（`node scripts/dev-varlighter.ts` 端口 `4756` 与 `4757`，`1280×900` 与 `390×844`）：通过（`0` console error、`0` 整页横向溢出、`0` 除 `.svg-plot-tooltip` 外内联 `style`、`/api/varlighter/*` 全 `200`，`.vl-arb-reasons` 在 3 条与 6 条态高度稳定在 `136px`）。

未运行：

- 本地 Windows 全仓 `pnpm test`、Linux 安装脚本与 `systemd` 验收（Windows 上涉及 POSIX 信号/权限的测试以分支及主线 Linux CI 为准）。
