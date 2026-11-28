# 资产页修为境界审查记录

- 日期：2026-11-29
- 范围：`web/src/asset-cultivation.ts`（新）、`web/src/AssetPage.tsx`（总览汇总格后加 `CultivationBar`）、`web/src/asset.css`（末尾《修为境界》）、`test/asset-cultivation.test.ts`（新）、`docs/asset.md`、`docs/frontend.md`。
- 等级：R1（纯展示，不改接口、数据库、配置与任何计算口径）。作者自审，没有独立审查。
- 回滚：v0.119.0，无需迁移。

## 作者自查

- 依据金额与总览第一格「折合人民币」同源（`measures.adjusted * ledger.fx`），页面不另起读取；估值不全时标「部分估值」。
- 境界门槛严格递增（测试逐项核对）；边界：恰好达到门槛入该境，负数为「凡人」，`NaN` 与无穷不渲染，踏天无下一境且进度为 1。
- 进度条用原生 `<progress>`，没有 `style=`，CSP 无报错。
- 浏览器：`node scripts/asset-demo.ts` 替身后端上 1280 与 375 宽度打开 `#/asset`，横栏显示「筑基 · 第一步 · 依据表内总额 ¥ 16.95 万 · 距 结丹 还差 ¥ 33.05 万 · 17%」，与 23,800.01 USD × 7.12 一致；375 宽度横栏改为纵向排列，页面 `scrollWidth` 等于视口宽度；控制台只有替身后端未挂的 `/api/host`、`/api/update`、`/api/read-token` 404。

## 已运行

- `pnpm check`、`pnpm build:web` 通过。
- 测试在 GitHub CI 上运行，结果见提交后的分支 CI。

## 未运行

- 本机未跑 `pnpm test`（按约定只在 CI 跑）。
