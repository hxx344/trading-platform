# CrossEx 残腿只减与发单前复核

2027-01-02，R3。基线 `f60f410c`（`v0.438.0`），首轮 `0ec44cd0`，增量 `f5c275b3`。按[模块范围](../crossex.md#残腿整步只减共享腿等待与人工逐笔复核2027-01-02r3)自审后，三路独立只读核查固定差异中的批次修复、共享 ADL 与调仓、人工分页。另一路独立复审仅检查 `0ec44cd0..f5c275b3`、改动函数及直接调用和断言。未发现 P0，首审两项 P1、三项 P2 已逐项复核，未留阻断项。

## 原问题与处置

- P1 `CX-REPAIR-STEP`。原先用整笔差额校验步长，合法整步也会漏发。`batch-repair.ts` 保留数量配比和实际缺口，`batch-budget.ts` 按真实终态核减和计分片。OKX 步长 100 万枚时，平仓 4050 万和 3050 万分别只减 4000 万和 3000 万，开仓回退 2950 万只减 2900 万。三例均留下 50 万在本批交人工，整步对照正常收尾。丢回执重启只查原号。名义配比和增仓不放宽。
- P2 `CX-ADL-PEER` 与 `CX-REBALANCE-QUEUE`。原先本地拦截经普通拒单包装后可在首次触发时停用。现在由 `portfolio-risk.ts`、`portfolio.ts` 保留 ADL 本地占用原因，`adl.ts` 在未发且无反证时计入恢复预算，连续 13 次占用后仍可在原窗口内按本组份额只减。`rebalance.ts` 在确认未发后冷却并重新采样，保留日尝试计数。真实拒单、撤权、发生反证和未决场景各走原保护分支。
- P2 `CX-PEPE-PAGES` 与 `CX-KORU-PAGES`。`client.ts` 对人工复核正成交逐页固定合约和时间范围，逐页先交同户查反证。100 条后验证空页，101 条可找到第二页目标。跨页重复、页头矛盾、金额冲突、超时和超出 1000 条均不放行。KORU 重启后只补记一次。查无归档和普通委托历史仍按原单页规则。
- `CX-CLOSE-RETRY`。`batch-orders.ts`、`batch-rules.ts`、`batch-budget.ts` 和 `auto-resume*.ts` 保存平仓只减核零或明确拒绝后的最早重试时点。首次立即处理，再次尝试至少间隔 1 秒和 2 秒，保留原次数上限。未决仍优先查原号。
- 按本次约定，未知撤单码仍按原号保守处理。替身码 `199999` 在本轮只撤一次，`100004`、`100007` 在第 0、1、2 秒重撤原号。未推定 Gate 生产错误码。真零头不合并到下一批。市价对冲仍不带保护价。

## 首审问题与增量复核

| 分级和编号 | 触发与处理 | 回归证据 |
| --- | --- | --- |
| P1 CX-REPAIR-RATIO | 1∶3 等配比反算产生循环小数，原精确等式使回退提前结束。`batch-repair.ts` 在 B 腿单位内用缺口和单步数量算最大整步，另验不超量。 | `crossex-multi-pair.test.ts` 的同名用例在修复前零发单，修复后 1∶3、1∶7 均只减 A 9，重启不再发。 |
| P1 CX-REBALANCE-MARK | 真实行情源在 12000 毫秒先报标记价失效，绕过临发过期判定。`book-spec.ts`、`market.ts` 与 `rebalance.ts` 区分单纯过期和规格撤销。 | `crossex-book-r3-audit.test.ts` 的 `CX-REBALANCE-QUEUE` 用规格历史、发单队列及模拟传输核对 6 秒盘口、12 秒标记、30 秒规格和同时撤销。 |
| P2 CX-REPAIR-SHRINK | 首轮取整目标和精确目标不同。仅在平仓已核零、原号与当前可减整步一致时允许缩量，落盘前后分别核对目标。 | `crossex-portfolio-adl.test.ts` 同名用例，0.095 先核零 0.09，随后只减 0.04 和 0.05。错目标或步长变化不重发。 |
| P2 CX-ADL-ENTER | 共享组仍在执行时调度入口互斥，另一组退出后还有未决时才到临发等待分支。 | 同文件 `CX-ADL-PEER` 分别调用调度准入及保护执行，验证占用、释放、超窗、预算耗尽。 |
| P2 CX-TRADE-TIME | 系统时钟回拨或消费短页耗时可能超出 8 秒预算。`client.ts` 同时按单调时间和系统时间限时，消费末行后再次检查。 | `crossex-generic-recovery-speed.test.ts` 的 `CX-PEPE-PAGES` 覆盖时钟回拨及处理末行超时。 |

## 验收及回滚

Windows 原生执行 `pnpm quality:plan`、首轮 `pnpm quality:test`，两轮 `pnpm check`、`pnpm build:web` 和 `git diff --check` 均通过。增量用 `node --test` 定向回放上述问题和路由拒单等 19 项，另核对旧盘口撤销、行情源时效、原号查无、调仓确认等 29 项，全部通过。使用隔离账本和替身。未改页面，浏览器全量分片和 Linux 检查由候选及主线 CI 执行。未运行真实服务、交易所、账户、探针或服务器操作。

回滚前停发并撤权，核清在途原号和各组合的实仓、批次残差与 ADL 分摊，备份现有账本。退回已签名 [v0.438.0](https://github.com/hxx344/trading-platform/releases/tag/v0.438.0)，无数据库迁移。旧版不识别新增的只减等待时点，非整步缺口可能再次整笔停发，未核清的原号或敞口必须先人工核对。

~~~quality
{
  "reviewed": "f5c275b3e3c4dd897ffd4c5a3a86b083786e56f0",
  "findings": [
    {"id":"CX-REPAIR-STEP","severity":"P1","cause":"whole-gap-step-veto","file":"test/crossex-multi-pair.test.ts","title":"CX-REPAIR-STEP 平仓补差和开仓回退先只减整步，余量留本批，重启不重复"},
    {"id":"CX-REPAIR-RATIO","severity":"P1","cause":"nonterminating-rollback-ratio","file":"test/crossex-multi-pair.test.ts","title":"CX-REPAIR-RATIO 循环小数配比回退只减最大安全整步，留下原比例余量"},
    {"id":"CX-REBALANCE-MARK","severity":"P1","cause":"expired-mark-as-revocation","file":"test/crossex-book-r3-audit.test.ts","title":"CX-REBALANCE-QUEUE 临发排队过期保留自动授权和原计数，冷却重采，反证保留原号"}
  ]
}
~~~
