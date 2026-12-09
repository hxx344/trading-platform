# 代码审查记录：DEX 价差页恢复预测挂单与下单测速

- **日期**：2026-12-09
- **风险等级**：R2（只加回页面与路由；两页组件、表单与提交逻辑按 `v0.236.1` 原样恢复；后端、接口、数据库不变）
- **基线与回滚版本**：`v0.237.0`（`d4f9ca09`）
- **范围**：`d4f9ca09..HEAD`（`4210e359` 功能基线与本轮意见修复提交）
- **结论**：第 1 轮 **`PASS`（0 个 P0/P1，1 个 P2、3 个 P3）**，P2 与 P3 均已修复

## 变更范围

- 从 `v0.236.1` 原样恢复：`web/src/varlighter/{VarLighterMaker,VarLighterOrderBench}.tsx`、`varlighter-{maker,order-bench}-form.ts`，单测 `web/test/varlighter-{maker,order-bench}-form.test.mjs`，浏览器测试 `web/browser/varlighter-{maker,order-bench}.test.mjs`，`varlighter.css`「预测型 Entropy ALO」小节，以及 `stampMsText`（`parts.tsx`）、`parseRangeTuple`（`form-shared.ts`）、`entropyAccountModeBadge` 与 `BenchBadgeTone`（`varlighter-form.ts`）。
- 修改：`web/src/route-parse.ts`（加 `maker`、`order-bench`）、`VARLIGHTER_TABS`、`VarLighterPage.tsx`（两页不依赖 `state`，在这两个页签时页头状态 30 秒刷新）、`web/test/varlighter-form.test.mjs`（恢复下单测速用例，路由用例改为六个页签）、`scripts/test-durations.json`、`docs/frontend.md`、`docs/varlighter.md`。
- 与 `v0.236.1` 的差异：`VarLighterMaker.tsx` 完全一致；`VarLighterOrderBench.tsx` 只把凭据链接与清空确认文案改为新页签叫法；`varlighter-order-bench-form.ts` 只把缺凭据提示改为「设置页」。

## 第 1 轮独立审查（只读子代理，看 `4210e359`）

已核实：路由与 `varLighterHref` 往返一致，`?tab=maker` 直达，其余旧子页回总览；两页在 `state` 未返回或失败时仍渲染，30 秒低频刷新只作用于这两个页签，切回其他页签恢复 5 秒；恢复的导出与 CSS 类与 `v0.236.1` 一致；浏览器测试不依赖旧页头、来源条或旧页签名；文档与代码一致。`tsc -p web` 无错，三个 form 单测通过。

1. **`[P2]` 下单测速缺凭据提示仍写「请先到实盘准备页录入」**（`web/src/varlighter/varlighter-order-bench-form.ts:247`）
   - **修复**：改为「请先到设置页录入」。
2. **`[P3]`** `route-parse.ts` 与 `VarLighterPage.tsx` 文件头注释仍写「四个页签」，已更新；`VarLighterOrderBench.tsx` 清空历史确认文案提到已删的「领先测速」，已去掉。
   - **未处理（登记）**：后端 `src/varlighter/order-bench.ts`、`engine.ts` 等处的「实盘准备页」旧称属后端文案，不在本次页面改动范围。

## 检查

- 本机：`pnpm check`、`pnpm build:web`、受影响的 web 单测（`node --test`）；预览替身 1280 / 390 宽度走查预测挂单、下单测速与总览，`scrollWidth === 390`，控制台只有替身未挂载接口的 404。
- 分支 CI（`4210e359`）：https://github.com/hxx344/trading-platform/actions/runs/48285842755 通过（含 `web-browser`）。
