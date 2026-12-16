# 2026-12-17 资产走势双线对照审查

R2，回滚到 `v0.290.0`。本次只涉及资产总览展示和图表组件的可选参数，没有数据库和接口变更。

## 范围和复核

- 首轮独立只读审查 `5a167103..4c83cb27`，检查 `web/src/AssetTrend.tsx`、`web/src/asset.css`、`web/src/svg-plot.tsx`、`web/src/svg-plot-geometry.ts`、`web/test/svg-plot-geometry.test.mjs` 和 `web/browser/asset.test.mjs`。已核对逐日快照、缺值与跨日间隔、切换区间、键盘和点选、轴对齐及原有直线与阶梯线兼容性。
- 第二位审查者仅复核 `4c83cb27..10fd8d02`、改动函数和直接调用处。除图表与几何用例外，增量涉及 `web/src/asset-format.ts` 和 `test/asset-format.test.ts`。
- 未发现 P0 或 P1。两项 P2 均修复并通过增量复核，无遗留项。

| 首轮问题 | 修复和证据 |
| --- | --- |
| P2 双线独立平滑导致首次出金前出现虚假差额 | 两线和填充上沿按累计出金变化约束切线。几何测试覆盖首次出金前重合及两次出金之间保持固定间距。 |
| P2 窄幅变化时相邻刻度缩写为同一数值 | 整条轴在缩写损失精度时改用完整金额，两图按较宽刻度留白。格式化测试和 390 像素浏览器均确认 10,050 与 10,100 可分辨。 |

## 验证

- Windows 原生 `pnpm check`、`pnpm build:web`、`node --test test/asset-format.test.ts web/test/svg-plot-geometry.test.mjs` 通过，单测 21 项。
- `web/browser/asset.test.mjs` 定向执行总览及两个切换账本用例。初次发现图表随容器反复增高，改为由容器决定高度。总览在修复后重跑通过，换账本用例复用之前的通过结果。
- 打包后的资产页使用替身账本，核对 1280、390、320 像素布局、四档区间、联动读数、部分估值、无记录、单点、稀疏记录、全零与查看记录。验收发现缺值时提示改变按钮位置，改为日期栏内提示并复测通过。最终增量重验 1280、390 与窄幅变化，无横向溢出、脚本或 CSP 错误。
- [修复提交的分支 CI](https://github.com/hxx344/trading-platform/actions/runs/49863020293) 通过，包含三组浏览器和六组测试。未改安装及服务激活，工作流按路径跳过 systemd。未连接真实交易所、未操作用户账本或部署服务器。
