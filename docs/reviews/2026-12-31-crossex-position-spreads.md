# CrossEx 双腿持仓开仓均价、开仓价差与当前价差

2026-12-31 · R2 · [持仓口径](../crossex.md#双腿持仓的开仓价差与当前价差)

只改读取和展示。两腿使用同一组合、同一账户快照。完整成交仍须与本组成本核对。历史截断时单独标明「成本参考」，不据此认定收益或授权下单。当前价差用表中未取整的两腿标记价，按空腿相对多腿计 bp。未改变账本写入、交易执行、鉴权或存储结构。

## 提交与独立审查

| 范围 | 核查结果 |
| --- | --- |
| `716ea7de..6923f2a8` 首审 | 持仓归属、成本、行情身份与页面展示。发现以下三项 P1，无 P0。 |
| `6923f2a8..bcbc693b` 增量复审 | P1-2 已关闭。P1-1 在全局成交断层前仍有遗漏。P1-3 另有一项 P2，未独立覆盖末笔成本时点有效但首批成交早于新仓的情况。 |
| 对齐主线 `1a5344ae` | 两笔提交对应 `a8c00acd`、`120012df`。`git range-diff` 仅首笔的工作台导入上下文随订单簿变化，第二笔等价。已重新构建并运行页面验收。 |
| `120012df..2a0cffd9` 增量复审 | 断层前记录只用于排除不可信成本。连续尾段已能证实本轮归零时停止。补测加仓、换仓和对冲冲突。P1-1 和 P2 关闭，无新增 P0、P1、P2。 |

- P1-1，单腿开仓回滚、同腿平仓回补或普通调仓会改变成本。原逻辑在历史不足时提前返回。现有连续尾段逐笔核对，允许确实配对的补差。缺口前可见的回滚、冲突和旧仓成交仍可否决参考，不用于拼接完整成交。覆盖缺口后无本组记录和仍有正常加仓两种情形。
- P1-2，部分合约同名但含义不同。成交与参考价差共用历史标的身份，页面也核对身份。EDGE、TQQQ 的非同标的组合仅保留逐腿均价。
- P1-3，平仓后同向同量重开，旧成本可能仍与数量相符。交易所快照明确提供毫秒创建时间时，分别与本腿成本时点、可见成交比对。新增两批之间换仓的独立反例，覆盖连续和有缺口的成交记录。

## 验收与回退

- Windows 原生 `pnpm quality:plan` 要求候选预验。功能基线 `pnpm quality:test` 选中 16 个测试文件并通过。三项首审反例及复审的两组断层反例均先复现再修复。最终运行 `node --test test/crossex-portfolio-entry.test.ts web/test/crossex-portfolio.test.mjs web/test/crossex-insights.test.mjs web/test/crossex-trade-trend.test.mjs`，68 项通过。`pnpm check`、`pnpm lint:ts`、`pnpm build:web` 均通过。
- 替身后端 Playwright 复测工作台与收益两项场景。模拟 MAGMA 持仓在 1680、1280、390 宽度下，均价 3.15 / 3.15441 对应 +14 bp，标记价 3.5987 / 3.59401 对应 −13.03 bp。核对成交加权、成本参考切换、收益明细、手机底栏遮挡及横向溢出。
- 未连接真实账户或交易所，未执行实盘委托、服务器部署或 WSL 验收。完整平台及 Linux 验收走仓库候选与正式发布工作流。
- 可回退至 [v0.433.2](https://github.com/hxx344/trading-platform/releases/tag/v0.433.2)，已核实为锁定正式版，九项附件齐全。无需迁移数据或配置。

~~~quality
{
  "reviewed":"2a0cffd9999301dbbb77ee79f2337021f8d19da0",
  "findings":[
    {"id":"CX-POSITION-REPAIR","severity":"P1","cause":"crossex-truncated-repair-evidence","file":"test/crossex-portfolio-entry.test.ts","title":"历史截断仍拦截可见的单腿回滚、同腿回补与普通调仓，允许正常尾批和已配对补差"},
    {"id":"CX-POSITION-IDENTITY","severity":"P1","cause":"crossex-entry-symbol-identity","file":"test/crossex-portfolio-entry.test.ts","title":"同名异物即使两腿有成本也不展示实际或参考开仓价差"},
    {"id":"CX-POSITION-REOPEN","severity":"P1","cause":"crossex-reopened-position-cost","file":"test/crossex-portfolio-entry.test.ts","title":"同向同量换仓时，交易所创建时间晚于本腿末笔成本就撤下原仓均价和价差"}
  ]
}
~~~
