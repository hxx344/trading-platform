# CrossEx 配对收益和逐期资金费审查

2026-12-28，R2。首审固定 `b6ed5112..44fdbaf5`，修复增量 `44fdbaf5..5ac6b5ee`。回滚版本为已核实正式附件的 `v0.399.0`，无需变更配置或数据库。

## 审查范围

- `src/crossex/{client,funding-history,module,portfolio,service,types}.ts` 新增按登录会话发起的只读查询。核对账户绑定、UID、凭据指纹、账本序列与配对、截至时间、分页及错误处理。未改交易命令、发单前检查、确认、执行、恢复和持仓投影。
- `web/src/crossex/CrossEx{Page,Portfolio,Insights,Account,ProgressPanel}.tsx`、`desk-insights.ts`、`desk-navigation.ts`、`entry-costs.ts` 和 `web/src/styles.css`。核对费用试算与委托参数隔离、已预览首批快照、风险提示和急停入口、分区切换及当前配对展示。
- 配套 `test/crossex-{client,execution,funding-history}.test.ts`、`web/test/crossex-{insights,maker-advice}.test.mjs`、`web/browser/crossex-{books,insights}.test.mjs`、[模块说明](../crossex.md#配对历史资金费) 和模块索引。

## 独立审查和处理

首审使用隔离上下文只读核对固定提交以及直接调用方，含 Codex Security 补丁风险评估。首审无 P0，提出 1 项 P1、3 项 P2。

| 级别 | 首审发现 | 处理及回归证据 |
| --- | --- | --- |
| P1 | 已知持仓号与流水合约矛盾时可能漏行却显示完整合计 | 先检查冲突，再剔除无关合约。资金费单测覆盖相反到达顺序、同场所异合约、场所矛盾及真正无关的流水。 |
| P2 | 更早区间无法找到区间之后才平仓的记录 | 账单严格按入账窗口查询，持仓核验覆盖至本次读取起点。跨窗单测和组合执行替身核对开仓、结算、平仓、翻窗后净额及原订单数和账本版本。 |
| P2 | 任务对腿非终态可能作为归属凭证 | 两腿均要求终态成交及匹配的方向，按时间检查先开后减。覆盖对腿未决、先减后开、单向 `SINGLE/NONE` 及证据不足的反例。 |
| P2 | 切离账户记录后空闲状态仍带历史轮询 | 仅在该区域可见且展开时请求历史，保留任务核查。浏览器断言会话请求从带历史恢复为 `history=0`。 |

另一名只读审查者复核 `44fdbaf5..5ac6b5ee`，确认四项均已闭环，未发现新的 P0 或 P1。复审补充一项 P2，要求对同一持仓编号归零再开添加回归断言。`456e61a8` 只改测试，构造不同任务先后开平两轮、合计与交易所平仓量相等的样本，断言流水仍为未归属。

测试增量 `5ac6b5ee..456e61a8` 由第三名只读审查者核对。第二轮开仓前已开和已平各 10，若去掉归零再开的保护，最终累计各 20 会误判归属，新增断言可以拦截。P2 已闭环，无遗留阻断。

## 验证与限制

- Windows 原生 `pnpm check`、`pnpm build:web` 和 `git diff --check` 通过。
- 首轮 `node --test` 运行 `test/crossex-{client,funding-history,execution,portfolio,portfolio-cost,history,opening-history}.test.ts` 及 `web/test/crossex-*.test.mjs`，391 项通过。修复后对资金费、旧绑定和持仓证据等场景复跑 11 项通过，未受影响用例沿用首轮结果。
- 补充反例后重新运行 `pnpm check` 及带覆盖率的 `test/crossex-funding-history.test.ts`，7 项全部通过，`funding-history.ts` 单文件行覆盖率 99.51%，分支覆盖率 87.72%。
- 替身 HTTP 服务和 Playwright 验收 1280 与 390 宽度，含 CSP、窄屏无页面溢出、分区、跨页、费用模拟、预览锁定、组合切换、急停及恢复。首轮 `web/browser/crossex-{insights,books,portfolio,maker-advice,history,balance,pairs}.test.mjs` 24 项通过。样式整理后复跑相关 12 项，后续修复后运行 `crossex-{insights,history,recovery,orders}.test.mjs` 9 项通过，包含切区后的请求和原号恢复。
- 历史归属依赖交易所流水、持仓号和保留的本地成交证据。无法归属或分页不完整时仅列已核小计，未按共享腿的当前仓位分摊。未使用真实凭据、交易所接口、服务器或 WSL，全量 Linux 测试由主线 CI 执行。

## 发布前浏览器补验

`2446206a` 的 [主线 CI](https://github.com/hxx344/trading-platform/actions/runs/52174698690) 在自动复跑后仍有两项 CrossEx 浏览器断言失败。[发布门禁](https://github.com/hxx344/trading-platform/actions/runs/52174698412) 已拦截 `v0.400.0`，未签名或发布，保留原标签。可回滚的正式版本仍为 `v0.399.0`。

`CrossExPage.tsx` 的新成本表把委托区的市价上限、名义配比错误重复列在多个模式行。R1 展示修复只在委托定价没有阻断错误或仅等待价差时显示成本比较。保留已有提示、预览禁用及用户输入。原有 `crossex-maker.test.mjs` 和 `crossex-sizing.test.mjs` 严格断言不变，补查有错误时隐藏比较，数量改正后恢复。

修复后 Windows 原生 `pnpm check`、`pnpm build:web` 通过。对 `web/browser/crossex-*.test.mjs` 的 14 个文件执行 `node --test --test-concurrency=2`，46 项全部通过。
