# 全平台说明精简与 CrossEx 实盘预览

2026-12-31，R2。首审 `92cf2246..1bd8d9f2`，增量复审 `1bd8d9f2..80d6b4b9`。范围含 `web/src/` 下 42 个展示文件、`web/browser/` 下 11 个替身用例文件及[前端说明](../frontend.md#全平台说明精简2026-12-31r2)、[CrossEx 预览](../crossex.md#实盘委托预览)和[模块索引](../module-index.md)。

## 审查

作者自审后，独立只读审查者分轮核对固定差异。八个工作区精简长段说明，公式和方法按需展开。核对了双腿报价与数量换算、保证金、无保护限价和残腿风险、恢复授权、提交前账户与时效复核。没有改动服务端、计算、下单与授权。

| 级别 | 首审发现 | 修复与浏览器断言 |
| --- | --- | --- |
| P2 | KORU 和 EWY 都用股，分批上限与未对冲量不易区分 | `CrossExPreview.tsx` 标明主腿标的。`crossex-sizing.test.mjs` 在修前复现失败，修后分别核对主腿 16 股 KORU 和挂单腿 2.4 股 EWY。 |
| P2 | 手动生成日报被描述为预览 | `DailyReportPage.tsx` 提示归档和开启飞书时的发送影响。`daily-report.test.mjs` 在点击前核对提示。 |
| P2 | 基差公式缺少 bp 换算 | `FundingArbReturns.tsx` 补回乘以 10,000。`funding-arb.test.mjs` 同时核对价差收益除以 10,000 及换向结果。 |
| P3 | 资金费说明缺少正负方向 | `NativeCostPanel.tsx` 区分正负费率。`native-spread-timed.test.mjs` 核对成本假设。 |

首审无 P0、P1。增量复审确认上述三项 P2 和一项 P3 均已修复，无新增问题。

## 验证与回滚

- Windows 原生 `pnpm check`、`pnpm lint:ts`、`pnpm quality:plan`、`pnpm quality:test`、`pnpm build:web` 通过。定向单测覆盖 16 个文件。另跑 `node --test web/test/crossex-form.test.mjs web/test/crossex-portfolio.test.mjs` 通过 90 项，复用未改动部分的结果。
- 用 Playwright 在 1280 和 390 像素宽度验收。覆盖总览、绩效、资产、行情、策略、期权、资金费、回放及设置等。绩效并发时一次等待超时，单跑 4 项通过。总览恢复「独立清算池」术语，修正测试定位和变量名后相关复测通过。
- 同一 PEPE 加仓替身下，对比旧版与新版 `.cx-preview` 默认可见文字，去空白后从 703 字符降至 452。390 像素宽下高度从约 696 降至 552 像素。首批 50,000 份 1000PEPE 对应 50,000,000 PEPE，报价旁保留一次无保护限价提示。展开恢复规则、返回修改均无发单请求。
- 增量修复后，`crossex-sizing`、`daily-report`、`funding-arb`、`native-spread-timed` 共 30 项通过，`crossex-pairs` 的 PEPE 加仓与 KORU/EWY 隔离 2 项通过。
- 未接真实账户，未发送飞书消息，未部署服务器。Linux 全量验收由候选与主线 CI 执行。可回滚到已发布的 [v0.430.6](https://github.com/hxx344/trading-platform/releases/tag/v0.430.6)，无需迁移。

~~~quality
{"reviewed":"80d6b4b91b81c4bd8af2f3b7c56450c40f859081","findings":[]}
~~~
