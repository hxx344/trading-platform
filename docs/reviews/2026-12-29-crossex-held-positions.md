# CrossEx 当前持仓明细与资费摘要

2026-12-29，R2。按[审查标准](../code-review.md)对 [当前持仓](../crossex.md#当前持仓只列非零实仓2026-12-29r2)进行自审、隔离作者上下文的独立只读首审和增量复审。

## 范围与回滚

- 首审区间为 `b33ed442..bbfdf89e`。涉及 `web/src/crossex/{CrossExAccount.tsx,crossex-form.ts,crossex.css}`、`web/test/crossex-form.test.mjs`、`web/browser/crossex-{pairs,venues,balance}.test.mjs`、模块说明和索引。修复区间为 `bbfdf89e..028fd90c`，仅涉及上述组件、表单工具、对应单测、场所浏览器测试和模块说明。
- 持仓明细取本组账户非零实仓。按完整合约合并旧场所字段与合约映射，分开显示实仓和仅有归属的记录。保留只读组合的查询范围提示。风险温度计与 KORU 摘要分别控制，平仓、一键平衡、调仓和 ADL 的操作条件未改。
- 可退至已核实 9 项锁定附件的正式版 [v0.411.0](https://github.com/hxx344/trading-platform/releases/tag/v0.411.0)。旧页面会重新出现空仓行。无配置或数据迁移。

## 审查结论

首审发现 P1-1，未发现 P0 或 P2。账户缺少标记价和名义金额时，持仓明细过滤了过期行情，KORU 名义摘要仍计入旧价。用 Gate 多 2 股、价格 10 与 Binance 空 2 股、过期价格 25 复现。新增单测在修复前得到 70，预期为 20。

`028fd90c` 将两处估值统一到 `positionValuation`，`Positions` 按现有页面时钟更新摘要。修复后的单测覆盖行情 11,999 毫秒至 12,000 毫秒、全部行情失效、规格过期、账户名义与标记优先。浏览器核实过期腿不再显示标记价和名义价值，合计为 20 USDT 且注明缺项。

由另一名独立审查者只复核修复区间、直接调用方和相关测试，确认 P1-1 已闭环。跨越有效期的静态快照由单测与组件时钟依赖核查覆盖，浏览器场景在刷新后注入已过期行情。未发现新增问题，剩余 P0、P1、P2 均为 0。

## 本地验证

Windows 原生，Node.js 24.22.1、pnpm 11.25.0。使用本地构建的生产页面、隔离账户、替身后端和 Playwright 驱动的 Chrome 验收。

- `pnpm check`、`pnpm build:web`、`git diff --check` 通过。
- `node --test web/test/crossex-form.test.mjs` 修复后通过 50 项，覆盖零与负零、极小空头、同合约去重、其他组的份额、旧版快照、无账户快照和资费时间边界。
- 以下定向浏览器测试在修复前后均通过 12 项。首轮设置 `$env:TP_CROSSEX_SCREENSHOTS='1'` 核对 1280 与 390 宽度截图。增量修复后重新构建并检查横向溢出、CSP 和过期估值，另复核 PEPE 桌面截图。按截图中的数量、价格和费率复现，Binance 1000PEPE 与 OKX PEPE 各一行。另覆盖只持有一腿、真实持有 KORU 的组合、KORU/EWY、只读选腿、平仓归零、账实差异和账户中断。

```powershell
node --test --test-concurrency=2 --test-name-pattern="只列本组实仓|导入 PEPE|从价差打开只选合约|KORU/EWY 隔离|持仓风险温度计|通用双腿预设栏|新增四所双向选择|常驻持仓情况|冲突死循环解困|近期成交截断|单腿后一键平衡未实现盈亏|持仓区按腿" web/browser/crossex-pairs.test.mjs web/browser/crossex-venues.test.mjs web/browser/crossex-balance.test.mjs web/browser/crossex-adl.test.mjs web/browser/crossex-history.test.mjs
```

未使用真实账户或交易所，未运行真实服务，未部署服务器。全量测试和 Linux 验收交由正式发布提交的主线 CI 执行。
