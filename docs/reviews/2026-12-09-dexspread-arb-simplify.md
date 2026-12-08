# 代码审查记录：自适应套利页面参数极简化（R2）

- **日期**：2026-12-09
- **范围**：
  - 首轮基线提交：`origin/main..fbdbfa98`（变基前 `367cf1a0`，`refactor(varlighter): 精简自适应套利策略参数与宽哥 L2 主入口`）
  - 修复增量提交：`fbdbfa98..d1e76eae`（变基前 `ac5942b2`，`fix(varlighter): 闭环 R2 审查高级区档位切换可达性与单测补全`）
  - 涉及文件：`web/src/varlighter/varlighter-arb-form.ts`、`web/src/varlighter/VarLighterArb.tsx`、`web/src/varlighter/varlighter.css`、`scripts/dev-varlighter.ts`、`web/test/varlighter-arb-form.test.mjs`
- **风险等级与审查方式**：R2（中风险，前端页面参数重排与表单分组重构，后端策略与持久化零改动）；独立只读子代理（`flash` 档）首审 + 增量复审。
- **回滚版本**：`v0.227.0`（`bfc8fdc0`，零数据/配置迁移，可直接无损回滚）。

## 审查结论

### 首轮独立审查（`origin/main..fbdbfa98`）
- **统计**：P0 = 0，P1 = 1，P2 = 1，P3 = 1。
- **问题与处置**：
  1. **[P1] `l2_band` 模式下隐藏「策略档位」选择器导致无法在页面切回旧档位及执行旧版本回滚步骤**（`varlighter-arb-form.ts:151`、`VarLighterArb.tsx:506-534`）
     - **处置（已修，`d1e76eae`）**：将 `showLegacyMode` 收窄为 `showLegacyInventory`（仅隐藏旧版 `inventoryMode` 与 8 项旧版数值参数），「策略档位」`<select>` 始终保留在默认折叠的「高级参数 → 执行与档位」组中，主区仍维持 4 个核心输入框 + 2 个安全开关不变；同步更新 `collapsedFieldCount`、`advSummaryParts` 与单测。
  2. **[P2] 3 组边界与失败路径测试缺口**（`web/test/varlighter-arb-form.test.mjs`）
     - **处置（已修，`d1e76eae`）**：补齐 `l2_band` 顺序模式 `wide_ioc`/缺省/`economic` 三分支冲突测试、存量 `standard`/`thin_edge` 仅改金额保留原档位回归、宽哥预设叠加预先非法守卫字段折叠区错误计数与兜底显露断言。
  3. **[P3] `arbLimitConflicts` 与 `arbVisibleFields` 对缺省 `l2HedgeMode` 兜底口径不一致**（`varlighter-arb-form.ts:190`）
     - **处置（已修，`d1e76eae`）**：统一为 `(form.l2HedgeMode ?? 'wide_ioc') === 'wide_ioc'`。

### 二轮增量复审（`fbdbfa98..d1e76eae`）
- **统计**：**P0 = 0，P1 = 0，P2 = 0，P3 = 0**，全部闭环项与共享契约调用方均核验通过，满足合并门槛。

## 已核实内容
1. `l2_band` 与旧版 `standard`/`thin_edge` 下 23 个数值字段与 4 组跨字段约束在隐藏/折叠态均具备错误兜底显露与自动展开能力，不会导致保存死锁。
2. 存量 `standard`/`thin_edge` 配置仅改金额保存时不静默篡改 `profile` 与 `inventoryMode`；一键切换宽哥预设会重置隐藏旧字段为合法默认值并与后端 `readArbConfig` 范围严格一致。
3. L089 脏草稿保护（`mergeServerDraft`、`sameArbForm`、`formRef`）与 strict CSP（零内联 `style=`）完整保留。

## 已运行验证
- `pnpm check`：通过（0 TS 错误）。
- `pnpm build:web`：通过（`vite build` 成功）。
- `node --experimental-strip-types --test web/test/varlighter-arb-form.test.mjs web/test/varlighter-arb-viz.test.mjs`：4/4 通过。
- `node --experimental-strip-types --test test/dex-l2-arb.test.ts test/dex-arb-adaptive.test.ts`：31/31 通过（首轮基线后后端未改动）。
- 替身后端 `scripts/dev-varlighter.ts` 无头 Chrome 实机验收（`1280×800` 与 `390×844` 双视口，修复前后均已跑通）：主区 4 框 + 2 开关 + 0 下拉、高级区默认折叠（10 项）、高级区内可从 `l2_band` 切回 `standard` 再一键切回、守卫/顺序对冲条件显隐、折叠区非法值禁用保存与标红、保存 HTTP 200 与刷新持久化、旧档位只改金额保持 `standard`、双视口零 JS/CSP 错误与零横向溢出。

## 未运行
- 真实交易所账户实盘下单与完整全仓 Linux CI（交由分支与主线 GitHub Actions 运行验证）。
