# 代码审查记录：DEX 价差页精简为四个页签

- **日期**：2026-12-09
- **风险等级**：R2（只改页面、路由、回滚提示文字与单测；后端、接口、数据库不变；实盘开关、模式切换、平仓与凭据的提交逻辑原样保留）
- **基线与回滚版本**：`v0.236.1`（`794474ea`）
- **范围**：`794474ea..b6a3227e`（`a620f062` 功能基线、`b6a3227e` 首轮意见修复）
- **结论**：第 1 轮 **可合并（0 个 P0/P1，2 个 P2）** → 修复后第 2 轮增量复审 **`PASS`**

## 变更范围

- 删除：`web/src/varlighter/` 下 `VarLighterScalp.tsx`、`ScalpProfitPanel.tsx`、`varlighter-scalp-form.ts`、`VarLighterMaker.tsx`、`varlighter-maker-form.ts`、`VarLighterLead.tsx`、`varlighter-lead-form.ts`、`VarLighterOrderBench.tsx`、`varlighter-order-bench-form.ts`、`VarLighterAccounts.tsx`、`VarLighterDetail.tsx`；对应单测 `web/test/varlighter-{maker,order-bench,scalp}-form.test.mjs` 与浏览器测试 `web/browser/{dex-accounts,varlighter-maker,varlighter-order-bench}.test.mjs`；`scripts/test-durations.json` 去掉这些条目。
- 修改：`web/src/route-parse.ts`、`web/src/App.tsx`、`web/src/varlighter/{VarLighterPage,VarLighterLive,VarLighterReady,VarLighterArb}.tsx`、`varlighter-form.ts`、`parts.tsx`、`form-shared.ts`、`varlighter.css`、`src/service/rollback-rules.ts`、`web/test/varlighter-form.test.mjs`、`web/test/varlighter-arb-form.test.mjs`、`docs/frontend.md`、`docs/varlighter.md`。
- 规模：删 9500 余行，增约 220 行。

## 第 1 轮独立审查（只读子代理，看 `a620f062`）

已核实：总览模式切换、失联标的停用与平仓、实盘页打开 / 关闭实盘、保存限额、停用配对、纳入实盘、清理白名单、凭据录入的请求体、二次确认与确认期间状态复核与旧代码一致；旧地址（含 `#/varlighter/detail/<键>`、`?tab=`）回总览；删除的 58 个导出在前端与测试中无残留引用；`更多统计` 展开后才挂载并请求 `entropy-cost`、`rebate-ledger`；线上剥头皮开关关闭、无持仓、凭据未录入（只读接口核对）。

1. **`[P2]` 回滚规则 `dex-scalp-account`、`dex-scalp-live` 的步骤与人工核对提示指向已删除的剥头皮页**（`src/service/rollback-rules.ts`）
   - **修复**：步骤改为先回滚到 `v0.236.1` 在 `#/varlighter/scalp` 操作再继续回滚；核对提示改为用只读 MCP `varlighter`（`view=scalp`）查看或回滚到 `v0.236.1` 查看。
2. **`[P2]` 删除的 Binance 连接用例同时覆盖了仍在用的 `refRecordingConnection` 与 `formatDbBytes`**（`web/test/varlighter-form.test.mjs`）
   - **修复**：改为直接调用 `refRecordingConnection` 补回全部断言，`formatDbBytes` 断言一并补回。
3. **`[P3]`** 叫法残留（「价差总览」「实盘准备页」）已统一为「总览」「设置页」；页头 Var 读取失败恢复为红色；限额折叠区改为参数出错时由 effect 展开，不再与状态不同步；`parts.tsx` 的 `SpreadChart` 及只为它服务的 `chartRange`、`clamp`、`ChartRow` 删除；`varlighter.css` 删除只服务于预测挂单的小节；`varlighter-form.ts` 两条语句挤一行已分开；文档「操作方向」写法与代码对齐。
   - **未处理（登记）**：`varlighter.css` 中账户资产、领先测速、下单测速、剥头皮几节仍有类名被其他页面共用，整节保留；`scripts/dev-varlighter.ts`、`src/varlighter/maker-engine.ts`、`src/varlighter/views.ts` 注释里的旧页面地址属后端与预览脚本，不在本次页面改动范围。
   - **已知取舍**：预测挂单观察盘（`maker-types.ts` 强制 observe，不下真单）仍按原配置后台运行，页面上不再有开关，已写入 `docs/frontend.md`。

## 第 2 轮增量复审（轻量档只读子代理，看 `b6a3227e`）

- 5 项逐一闭环：回滚规则 `sources` 原句仍各命中文档 1 次，`test/rollback-preview.test.ts` 21 项通过；补回的 `refRecordingConnection`、`formatDbBytes` 断言与实现一致；页头只在 Var 报错、行情流未连接、目录失败时为红色；限额折叠区由 effect 展开；删除的函数、类名在 `web/src`（含共用 `varlighter.css`、`parts.tsx` 的 Aster 接针、资金费组合、MEV 页）无残留。
- 新问题：无 P0–P2；P3 仅 `parts.tsx` 多一空行，不处理。

## 已运行

- `pnpm check`（exit 0）；`npx tsc -p web/tsconfig.json --noEmit --noUnusedLocals` 对改动文件无新增未用项。
- `node --test web/test/*.test.mjs` 本机全部通过；`pnpm build:web` 通过。
- 分支 CI：`a620f062` 手动运行 https://github.com/hxx344/trading-platform/actions/runs/48277943143 全部通过；`b6a3227e` 手动运行 https://github.com/hxx344/trading-platform/actions/runs/48279258303 。
- `node scripts/dev-varlighter.ts --port 4746` 替身后端浏览器：1280 宽度走查四个页签、模式切换回 200、折叠区按需请求、旧地址回总览；390 宽度四个页签无横向溢出；修复后复验四个页签无控制台报错。

## 未运行

- 真实服务器上的页面走查（发布后由用户使用时确认）。
