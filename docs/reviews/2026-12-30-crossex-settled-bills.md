# CrossEx 历史已实现资金费

2026-12-30，R3。功能范围 `549f4b71..a2eb3a0f`。回滚至[已签名的 v0.430.2](https://github.com/hxx344/trading-platform/releases/tag/v0.430.2)，已核对 CI、发布运行和九个锁定附件。回退前暂停相关条件任务，核清原号与实仓，保留账本和配置。

## 范围与复现

- [配对历史资金费](../crossex.md#配对历史资金费)涉及 `src/crossex/{service-history,funding-history}.ts`、`web/src/crossex/{CrossExInsights,WorkbenchRecords}.tsx`、`web/src/crossex/funding-window.ts`、`test/crossex-{execution,funding-history,portfolio}.test.ts` 和 `web/{test,browser}/crossex-insights.test.mjs`。仅修改历史查询和两处页面展示，不改变收付、发单、核单、条件退出规则或持久化格式。
- 在 `549f4b71` 上，同账户另一组交易写入以及本组委托待核都会引起查询冲突。按绑定、组合和任务复核后，其他组合的进度不再使查询失败。共享腿、待核、同量换仓只列入账流水。中途换绑仍拒绝，超时与身份变化分别提示。
- 两个合约冲突分支分别用已知持仓号对应不同合约、账户级场所与具体交易所不相等的替身复现。[Gate 接口](https://www.gate.com/docs/developers/apiv4/en/crossex/)的账户流水包含场所，合约可缺。截图无原始流水，不能据此认定实盘返回过 `CROSSEX`。该兼容仅限展示，计入本组仍需完整合约、同户持仓号与独占成交证据。具体冲突整号排除，没有可独立展示的记录时保留冲突提示。

## 独立审查和处置

固定 `549f4b71..0c9c7c75`，独立只读首审及交易与权限边界审查。登录会话、只读令牌限制、凭据复核、隐藏私有编号以及条件退出严格入口均保留。两项 P1 分轮处理。

| 编号 | 触发条件与影响 | 回归证据 |
| --- | --- | --- |
| CX-BILL-ID | 补查不到历史持仓时，同一持仓号的两条矛盾流水可能一起进入未归属净额。 | 修复前排除笔数为空。修复后交换顺序，跨腿、异合约及异场所均排除两条，另一持仓号独立计入。完全无关的合约不影响结果。 |
| CX-BILL-PENDING | 同一任务的待核状态解除时，页面会恢复旧响应的本组小计。 | 修复前未刷新就恢复 +0.76 USDT。修复后双入口持续展开，核清后仍为未归属，只在刷新取得新响应后恢复小计。 |

独立增量复审 `0c9c7c75..2fc5ab8f` 核销 CX-BILL-ID。CX-BILL-PENDING 已覆盖页面现有数据，仍需处理在途请求。Playwright 暂扣待核前生成的已核响应，待核解除后放行，旧小计确实重现。`2fc5ab8f..b3789562` 的复审确认旧请求迟到场景已解决，又发现两个入口首次在待核时读取，响应与解除核对在同一次渲染中提交，仍会出现旧小计。

第三轮后重新对齐方案。首次布局时请求可能尚未发出，等到下一次渲染时请求可能已结束，原有的在途请求标记无法覆盖整个区间。`a2eb3a0f` 改由两个入口按会话、绑定、配对、任务和查询窗口登记核对状态。在查询发起时取得有效代次，待核时不发放代次。进入待核会使缓存和在途代次一同失效。首次待核、切换时间窗、关闭最后一个入口分别有回归断言。

独立深度增量复审 `b3789562..a2eb3a0f` 已核销 CX-BILL-PENDING。两个入口仅在新的有效响应到达后恢复归属。最终无未决 P0、P1 或 P2。

## 验证

- Windows 原生。首审基线的 `pnpm quality:plan --risk R3` 和 `pnpm quality:test --risk R3` 覆盖 16 个定向文件。未影响的关联路径复用这轮结果。
- 增量修复后 `pnpm check`、`pnpm build:web`、`git diff --check` 通过。客户端、资金费与页面收益单测 120 项通过，执行服务、组合与条件退出定向 10 项通过。严格读取拒绝页面兼容输入，不触发条件退出。覆盖同 UID 换绑、限频、慢分页、时限耗尽、原号待核和共享仓。
- 最后一轮 `pnpm check`、`pnpm build:web`、页面收益单测 12 项及 Playwright 定向用例通过。React 19 内存回放使用实际组件的读取逻辑和共享订阅，两个入口同发一次请求。回包与解除待核同时提交时，修复前两处均误判已核，修复后两处均保持待核。
- Playwright 在替身后端验证 1280 与 390 像素的组合收益、翻窗、冲突提示、换绑、待核解除、首次查询、延迟送达及共享刷新。查看过两种宽度截图，检查无页面横向溢出、CSP 违规、交易写请求及发单。
- 使用真实客户端解析替身响应，模拟 Binance 1000PEPE 多和 OKX PEPE 空的 20 批成交、5 期双腿资金费与长整数流水号。7、30、90 天均核得 5 期、每期 +0.0577 USDT，总计 +0.2885 USDT。数值仅为测试数据。
- 未读取真实账户、运行实盘或升级服务器。Linux 全量检查交由候选与正式 CI。

~~~quality
{
  "reviewed": "a2eb3a0f17c1060bbbe8569a2e82408756036cd9",
  "findings": [
    {"id":"CX-BILL-ID","severity":"P1","cause":"crossex-funding-position-identity","file":"test/crossex-funding-history.test.ts","title":"历史持仓缺失时同号流水之间的合约或具体场所矛盾仍整号排除"},
    {"id":"CX-BILL-PENDING","severity":"P1","cause":"crossex-funding-stale-ownership","file":"web/browser/crossex-insights.test.mjs","title":"CrossEx 组合实收和分期明细按需读取，切区保留委托，模拟费率不写入，窄屏可查"}
  ]
}
~~~
