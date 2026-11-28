# DEX 价差 Lighter 一档加订 ticker 审查

2026-11-29，R2（行情读取；实盘下单限价、风控与提交前复核读到的 Lighter 一档来源变了，判断逻辑不变）。基线 `52b2ecf`（v0.124.0），回滚版本 `v0.124.0`。范围：`bfe9199`、`82041ae`、`71ca63a` 与收尾提交，文件为 `src/varlighter/{feeds,lead-streams}.ts`，测试在 `test/{lighter-book-top,dex-lead,varlighter}.test.ts`，文档在 [dexspread.md](../dexspread.md) 第 28 节、[varlighter.md](../varlighter.md) 与 [live-results.md](../live-results.md)。没有页面、库表、状态键、设置项与接口改动。

三轮独立只读审查（`/review`，每轮新开子代理，与作者上下文隔离，只给差异范围）。第一轮看 `52b2ecf..bfe9199`：0 个 P0、0 个 P1、3 个 P2、2 个 P3。第二轮看增量 `bfe9199..82041ae`：0 个 P0、**1 个 P1**（第一轮修复引入，审查者用临时脚本复现）、2 个 P2。第三轮看增量 `82041ae..71ca63a`：0 个 P0、0 个 P1、2 个 P2、3 个 P3，结论是增量可以合入，尚缺审查记录与文档回填。第三轮之后的收尾提交只补一段领先流用例、挪注释、两处常量合一和文档，没有再开第四轮，以分支 CI 为证。

| 轮次 | 级别 | 问题 | 处理 |
| --- | --- | --- | --- |
| 一 | P2 | 实盘流里 ticker 压过盘口的上限是一档有效期（75 秒），领先流是 1 秒；ticker 漏推而盘口那一批净变化为空、或 ticker 撮合时间异常偏大时一档钉在旧价上 | 已修（`82041ae`）：上限 `TICKER_AHEAD_MS = 1_000`；已有 ticker 过期后不再挡撮合时间更早的；文档写明实际上限 |
| 一 | P2 | 测试缺口：ticker 过期回到盘口价；抢先期间 `market_stats` 只改标记价 | 已补（`82041ae`） |
| 一 | P2 | 审查记录未建、`pnpm test` 未运行 | 已补：本文件与分支 CI |
| 一 | P3 | 抢先期间 `market_stats` 改标记价时确认时刻取了盘口的 | 已修（`82041ae`）：取 ticker 的收到时刻 |
| 一 | P3 | 领先流类注释挂在常量上 | 已修 |
| 二 | **P1** | `mergeTop` 里的过期处理用了函数开头取的盘口对象。盘口卡住超过 15 秒、期间收到 ticker、ticker 过期后第一条 `market_stats` 触发立即重订时，旧对象仍是已同步状态，刚作废的旧价被重新记成一档并被后续 `market_stats` 当成新确认 | 已修（`71ca63a`）：`expireTicker` 重新取当前盘口，且只在一档此刻仍取自盘口（`bookTops`）时才改回；补复现用例。第三轮核实立即重订、推迟重订、只释放不重订三条分支都不会回写旧价 |
| 二 | P2 | ticker 到期后没有定时出口，上限依赖该市场下一条消息的间隔 | 已修（`71ca63a`）：每秒的定时检查里清理过期 ticker，上限为 1 秒加一个检查周期；补用例 |
| 二 | P2 | 领先流没有同步放开「已有 ticker 过期后不再挡撮合时间更早的」 | 已修（`71ca63a`）；用例在收尾提交补上（第三轮 P2） |
| 三 | P2 | 领先流上述条件没有用例 | 已补：`test/dex-lead.test.ts` 第 7b 段末尾 |
| 三 | P2 | 28.5 没有回填后两个提交、引用的审查记录不存在 | 已补 |
| 三 | P3 | `syncBookTop` 的注释留在 `expireTicker` 上方 | 已修 |
| 三 | P3 | 两份 1 秒上限常量 | 已修：领先流引入 `feeds.ts` 的 `TICKER_AHEAD_MS` |
| 三 | P3 | 文档没写盘口频道自己卡住而 ticker 正常时的新行为（一档在 ticker 新价与盘口旧价之间来回） | 已补：28.3 |

待核实（审查者给不出复现路径，不阻塞，登记在 [live-results.md](../live-results.md)）：

- 两个频道的 `last_updated_at` 是否在所有市场上同一时钟、同一单位，盘口批次的值是否不小于批内最后一次一档变化的撮合时间。只在主网 BTC、ETH、NVDA 与 RH BTC 上实测过。字段缺失时代码退回只用盘口，不会用错价；ticker 压过盘口最长 1 秒加一个检查周期。
- 撮合时间相等时领先流里 ticker 与盘口都会发，实盘流取盘口。只影响测量。

审查者核实无问题的内容：

- 订阅生命周期：连上与新加市场各订一次，退订市场时一并退订并清空，盘口重订不动 ticker，断线清空；每条连接最多多 10 个订阅。
- 退回路径：盘口未同步、倒挂、一侧为空、超期、不带撮合时间时都走原来的 `releaseBookTop` 或盘口价；深度与冲击仍按盘口自己的状态算；ticker 触发时不清 `statsChecked`，盘口卡住检测不被削弱。
- ticker 价只经 `syncBookTop` 写入，写入时必然加入 `bookTops`，每次 `releaseBookTop` 都退回 `market_stats`，不存在「ticker 已删、一档仍是 ticker 价、又没人改回」的状态。
- 定时检查里触发 `onTop` 不是新路径（`tick → resyncBook → releaseBookTop → recordTop` 原本就有）。

已运行：

- 本机 `pnpm check`（每个提交上各一次，通过）；本机公共行情实测 ticker 与 `order_book` 的到达先后（[dexspread.md](../dexspread.md) 28.1）。
- 分支 CI 手动运行：`bfe9199` 上 [46179642284](https://github.com/hxx344/trading-platform/actions/runs/46179642284)、`82041ae` 上 [46180164309](https://github.com/hxx344/trading-platform/actions/runs/46180164309)、`71ca63a` 上 [46180510923](https://github.com/hxx344/trading-platform/actions/runs/46180510923) 均全部通过。`82041ae` 上的通过说明当时的用例没有覆盖第二轮的 P1，该路径的用例在 `71ca63a` 加入。收尾提交的运行见发布提交信息。

未运行：

- 本机测试（约定只在 CI 跑）。
- 真实交易所账户联调；服务器上的 ticker 领先、对冲腿静默期被挡次数与开仓次数的净变化，登记在 [live-results.md](../live-results.md)。
