# CrossEx 本次开仓成交与成本核对

2026-12-21，R2。当前同标的、同计价币、等量开仓完成后自动补查成交。仅登录会话读取当前任务，独立计算本次成本。核清未决后可回退到已核实的正式版 `v0.349.0`，无库结构与配置迁移。

## 范围与审查

- 固定首审 `839244cb..4814ea32`，增量复审 `4814ea32..1877f24e`。作者自审后，两位独立审查者分别只读核对功能基线和修复增量。首审按 D1–D7 和本地补丁风险检查核对会话、凭据与交易隔离。
- 后端为 `src/crossex/` 的 `ledger.ts`、`module.ts`、`service.ts`、`pair.ts`、`history.ts`、`opening-history.ts`。执行账本按当前任务只读，取数不挂接交易证据，不修改委托、执行或恢复。校验账户锁、绑定、任务及凭据，拒绝只读令牌。
- 页面为 `web/src/crossex/` 的 `CrossExPage`、`CrossExProgressPanel`、`CrossExOpeningHistory`、`CrossExHistoryPanel`、`CrossExHistorySummary`、`CrossExOrderRows`。另含模块文档、两份 Node 测试和浏览器用例。

## 发现与处理

| 级别 | 首审发现 | 修复与失败路径 |
| --- | --- | --- |
| P1 | 限价外成交或冲突原单可能进入汇总 | `opening-history.ts` 核对逐笔限价及委托量、类型、有效方式、限价。买卖两向越价、冲突补费均拒绝，市价参考价不作限价。 |
| P1 | USDC 组合未显示原币损失 | 单独汇总任务原计价币损失。两批 BTC 合计损失 1 USDC、手续费 0.4 USDC，USDT 总额留空。 |
| P2 | 账户历史过期会清空本次查询 | `service.ts` 区分普通过期与绑定失效。账户历史过期后再读本次任务不再重复请求四页。 |

增量复审确认三项均已修复，未发现新增 P0–P3 问题。按当前 R2 范围交付。

## 验证

- Windows 原生 `pnpm check`、`pnpm build:web`、`git diff --check` 通过。
- 基线运行 `test/crossex-{opening-history,history,execution,multi-pair,client}.test.ts`、`test/architecture.test.ts` 和 `web/test/crossex-{form,entry}.test.mjs` 共 244 项通过。另跑只读令牌白名单、只读投影和跨场所配对 3 项通过。七批 Maker 替身累计 1,000 股，250 笔逐笔，去掉重叠和其他任务后差价损失 −10 USDT、手续费 0.25 USDT、合计 −9.75 USDT。
- Playwright `web/browser/crossex.test.mjs` 用 1280 / 390 验收自动补查、近期截断、历史费用、全部成交、失败状态、Maker 和持仓 7 项。截图保持原光标样式后重跑新场景通过。账户记录收起时自动加载，分页不重复回查，近期成交可跳转，核对横向溢出、内联样式和页面异常。
- 三条新增断言先在未修复代码上失败。修复后重跑检查和构建，开仓与历史有关的 49 项 Node 测试、自动补查和成交页 4 项浏览器测试全部通过，未受影响的检查复用基线结果。
- 仅使用隔离账本和模拟交易所，未访问实盘，未部署服务器。全量与 Linux 验收由发布 CI 完成。

## 合入后检查

候选标签 `v0.350.0`（`886ba72d`）的主线 CI 在 `test (2)` 发现静态 409 提示映射遗漏，签名和发布均未执行。基线定向测试漏选了 `test/crossex-refusal-contract.test.ts`。本地重现后，主线 `b9dbb41e` 已补入任务和页码两条映射。本次保留主线提示，按 L233 补齐另外五条补查失败的精确文案，把 `opening-history.ts` 纳入静态与模板两类契约测试。仅补展示映射和用例，R1 自审，原标签保留，回滚仍为 `v0.349.0`。

在 `d5581e6e` 上复验 `pnpm check`、`pnpm build:web` 和差异检查。提示契约、表单、补查共 50 项及开仓补查、历史路由和只读令牌 5 项测试通过。Playwright 复验近期截断、成交费用、全部成交和开仓自动补查 4 项通过。未访问真实交易所。
