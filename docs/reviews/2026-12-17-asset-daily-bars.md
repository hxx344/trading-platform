# 2026-12-17 资产总览每日变化柱形图审查

R2。只改资产总览的图表展示与联动。回滚至 `v0.298.0`，账本、估值、出入金处理和接口不变。

## 独立审查

- 首轮以 `106658ba..3c1a67f5` 为准，核对 `web/src/AssetTrend.tsx`、`web/src/asset-format.ts`、`web/src/asset.css`、`test/asset-format.test.ts`、`web/browser/asset.test.mjs`、`docs/asset.md` 和 `docs/frontend.md`。检查首末可计算日、零值与缺口、单点、上下图按日期选中、区间外游标、窄屏布局与测试。
- P0、P1 为 0。唯一 P2 是更新金额时重建游标，键盘选择跳回末日。浏览器复现时，已选日期的 23,095.00 变成末日的 25,385.00。
- `bc996095` 让两张图按日期序列复用游标，金额继续读取最新数据。另一位独立审查者复核 `3c1a67f5..bc996095` 的游标和两处直接使用者、刷新测试和失败记录。P2 已关闭，无遗留问题。

主线合入资金费变更后，以 `52f4429d` 为基线重放，`git range-diff` 确认两项改动分别与 `f7100329`、`68caef43` 相同。同步后重验类型、构建和[分支 CI](https://github.com/hxx344/trading-platform/actions/runs/49904622979)，均通过。

## 验证

- Windows 原生 `pnpm check`、`pnpm build:web` 通过。`node --test test/asset-format.test.ts` 通过 15 项，涵盖跨年缺日、跨期差额、估值缺失、零值和单个可比日。
- 打包页面使用替身账本验收 1280、390、320 像素，覆盖四个区间、首尾缺日、中间空缺、单日、全零、无数据和查看记录。未见横向溢出、脚本或 CSP 报错。
- 增量修复后重跑类型检查、构建和 `web/browser/asset.test.mjs` 中总览联动、缺日导航、金额刷新三项，均通过。390 像素触屏验收通过，点选、取消和区间切换读数正确。复用未改动的格式单测和布局验收。
- [修复后的分支 CI](https://github.com/hxx344/trading-platform/actions/runs/49904165986) 通过。未改安装、服务和交易路径，未连接真实交易所、操作个人账本或部署服务器。
