# 原生跨所自选挂单方、成交核对与手动调平

2026-12-31，R3。[原生跨所](../native-spread.md)与[执行器](../executor.md)。起始基线及已核对可回滚版 `6998803e`（`v0.430.8`），首审 `6998803e..21b28205`，增量复审 `21b28205..98733a3e` 与 `98733a3e..90f19aac`。回退前停用新增规则、按原号核清在途委托和已对冲量、处理两侧仓位并备份账本。旧版无法接管 Bitget 挂单。未读生产凭据、运行实盘或升级服务器。

主线随后前进到 `f71dde93`（`v0.431.0`）。`git range-diff` 核实 4 个本地提交在对齐前后补丁逐一相等（`21b28205` → `7fafbbef`、`98733a3e` → `23e911dd`、`90f19aac` → `44c0f9ef`、`1ab7e4ed` → `a17280d0`）。对齐后复审 `44c0f9ef..a17280d0`，候选验证后增量范围 `4ad422a4..388e7fa7`。正式功能范围为 `f71dde93..388e7fa7`。

## 范围与审查

- 交易执行涉及 `src/connector.ts`、`src/live/bitget.ts`、`src/legs/executor.ts`、`src/native-contracts.ts`、`src/native-spread/{execution-price,executor-runtime,records,rules,single-order}.ts` 和模拟场所。页面涉及 `web/src/{native-spread,dual-leg}` 的委托、持仓、规则及任务卡和相应单元与浏览器用例。独立只读规划、作者自查和隔离上下文的两路固定提交审查。交易边界按 Codex Security 核查直接路径。未扩展交易权限。
- 来报 P1。在原单确有成交、逐笔全量相符且续页为空对象或空列表字段时，旧版可能始终报统一账户分页不是有效列表。用相同异常提示的替身回放，不据此推断用户的私有响应或最终成交。仅允许指定原单的有限空页格式。第一页缺失时有界改用订单号再查，保留详情、逐笔合计、重复成交、游标与价格核验。五次撤单无终态保留人工处理和锁，重启只核原号。
- 首审 P0。已知原编号的逐笔显示异主时，详情查无、失败或坏行可能掩盖冲突。各页先识别同号异主并冻结自动查撤。活动时标、争议正量及回写失败的证据保留在原操作上，低于下限不能结清、对冲或重挂。迟到的正成交及单腿持仓不同步时，调平须额外核验无余单、方向、账户与实仓。三项均补失败用例。
- 首审 P1。持续触发的空腿挂单按多空顺序比对二次预览的场所、时钟和代次。人工交接后复核次数耗尽，手动刷新持仓可复核最早一笔，保留单笔间隔。无安全查询途径的原单只能人工在交易所核对处理，登记交接，不能据此将原单改成已成交或未成交。P2 仅回执时改为显示已记录量与最终成交待核。
- 首轮复审进一步发现无编号受理后首次查询异主、缺客户号或前置坏行漏记正量、拒撤后最新活动回报未保留的 P0 分支，以及交接后才出现冲突、同户凭据更新和实仓已人工处理的 P1 分支。补齐各分支的原号证据。手动复核允许同户同模式的新凭据，读取期间核实本次绑定。`src/http-execution.ts` 和任务区使用当前核对标识，旧请求不能确认新情况。第二轮复审确认相关 P0 路径已闭环。
- 第二轮仍有 P1。仓差恢复为旧值或刷新失败时，原确认可能仍然有效。暂停实施后独立重新规划，仅保留历史仓差作为证据。由当前写者按最新成功的复核授予临时确认，刷新开始、换绑、重启、到期或后台发现实仓变化均不沿用。第三轮增量复审核实交接资格、并发失效、反向仓和同量回归，异主交接独立可达。作者及独立复核均无遗留 P0、P1 或 P2。

## 离线对照

固定 Binance 做空挂单、Bitget 统一账户市价做多，每笔 BTC 0.01。独立 SQLite 账本，使用 `test/native-spread-timed.test.ts` 的双场所替身、`test/live-bitget.test.ts` 的本地 HTTP 回应与两版真实执行器和 Bitget 查询解析器。仅构造模拟挂单与成交，未访问交易所。每版 50 个独立的 125 秒任务窗口。相同的五类返回各十次，虚拟往返时间依次 20、25、30、35、40、45、50、60、75、90 毫秒。并行查询在同一模拟时间片返回。本地计算和首腿核清到对冲发出不加时，不能据此推断线上零延迟。

| 逐笔明细情形 | 旧版平台核清且等量完成 | 新版平台核清且等量完成 |
| --- | ---: | ---: |
| 单页 | 10 | 10 |
| 有游标，末页 list 为 [] | 10 | 10 |
| 有游标，末页为空对象 | 0 | 10 |
| 有游标，末页 list 为 null | 0 | 10 |
| 详情 0.01，逐笔合计 0.007 | 0 | 0 |

- 两版替身各完成 50 对模拟撮合，均一腿一单，不发生重复补单。平台按计划等量核清 20/50 → 40/50，完成数与完成率均为 2 倍。转人工 30/50 → 10/50。剩余 10 笔均为数量矛盾，必须拦截。每类等权是压力测试安排，不代表生产分布。
- 两版本都核清的 20 笔，用最近秩计算 P50 / P95。挂单等待固定 500 / 500 ms，首腿确认到发对冲为同一模拟时间片。对冲发送至核清从 140 / 300 ms 降至 100 / 225 ms，整笔受理至完成从 640 / 800 ms 降至 600 / 725 ms。不得以卡单超时当成交耗时。未达到 100 倍目标。缺少实盘逐笔原始响应、机会总量与同口径耗时分布。

## 验证

- Windows 原生检查。`pnpm quality:plan --risk R3`、`pnpm check`、`pnpm lint:ts`、`git diff --check`、`pnpm build:web` 通过。第一次增量后 `pnpm quality:test --risk R3` 通过，另跑执行器、故障组合和快速推进 133 项全过。第二次增量后五个浏览器文件（含 1280 / 390 的选边、调平、仅回执及再次交接）32 项全过。`node --test` 定向执行器、HTTP、Bitget、单腿和分时共 233 通过，Windows 缺 POSIX 权限的 5 项和未提供旧源码的 2 项交 CI。同户凭据轮换追加断言复跑通过。第二次 `pnpm quality:test --risk R3` 通过。最后一轮单腿、分时和原生快速推进 107 项及单腿浏览器 4 项全过。对齐主线后，定向单测文件清单相同，复用以上定向结果。重新运行类型、静态检查、网页构建与五个浏览器文件，32 项通过。
- [初次候选](https://github.com/hxx344/trading-platform/actions/runs/52834868913) 的单测分片 4 发现两项兼容问题。P1，持仓刷新途中写入权被接管，新增的交接复核抛出失锁异常，导致已读到的持仓也无法显示。`388e7fa7` 只在该处捕获失锁并立即返回只读结果，后续写命令继续拒绝。P2，Variational 无编号原单的旧用例未带核对标识。增加无标识仍锁定、有标识才交接且绝不重发的断言。两项均在 `test/native-spread.test.ts` 加强失败路径验证。复跑 `pnpm check`、`pnpm lint:ts`、两个场景及子用例 15 项、原生跨所与单腿、分时、快速执行四个文件共 226 项通过。未改回放路径和页面，复用 `a17280d0` 的离线对照与浏览器结果。
- `4ad422a4..388e7fa7` 独立增量复审核实失锁提前返回，其他异常继续外抛。人工交接从当前任务取核对标识，界面、HTTP 与事务校验一致。无遗留 P0、P1、P2。Linux 全量、安装和巡检交新候选 CI。未使用 WSL，未做实盘测试。

~~~quality
{
  "reviewed": "388e7fa7d1b3f183da800aab6af0e7d80e5854aa",
  "findings": [
    {
      "id": "NATIVE-REFRESH-LEASE",
      "severity": "P1",
      "cause": "native-handoff-refresh-writer-loss",
      "file": "test/native-spread.test.ts",
      "title": "原生手动持仓边界：不完整快照禁止新标但可取消、余量归零清理、活跃单腿规则拒标、失锁不越权、建表失败不拖垮规则"
    },
    {
      "id": "BG-UTA-EMPTY-TAIL",
      "severity": "P1",
      "cause": "bitget-uta-order-fills-empty-page",
      "file": "test/live-bitget.test.ts",
      "title": "Bitget UTA 市价单逐笔空末页仅在原单与累计成交一致时结清，缺证不重发"
    },
    {
      "id": "BG-UTA-TRADE-OWNER",
      "severity": "P0",
      "cause": "bitget-uta-fill-owner-conflict",
      "file": "test/live-bitget.test.ts",
      "title": "Bitget UTA 同号逐笔异主优先于详情失败、查无、坏行和续页，明细正量保留待核下限"
    },
    {
      "id": "BG-MAKER-TIME",
      "severity": "P0",
      "cause": "bitget-maker-receipt-regression",
      "file": "test/native-spread-timed.test.ts",
      "title": "Bitget 挂单的活动时标和逐笔正量抵御旧零撤，重启只按所见下限核原单"
    },
    {
      "id": "NATIVE-LATE-POS",
      "severity": "P0",
      "cause": "native-late-fill-position-lag",
      "file": "test/native-single.test.ts",
      "title": "人工接管三次失查后重启手动复核，迟到正成交与滞后持仓不能超补"
    },
    {
      "id": "BG-MANUAL",
      "severity": "P1",
      "cause": "native-unqueryable-handoff",
      "file": "test/native-spread-timed.test.ts",
      "title": "Bitget 同号异主停止查撤且不对冲，重启后仅允许有记录的人工交接"
    },
    {
      "id": "NATIVE-RECHECK",
      "severity": "P1",
      "cause": "native-ack-reconcile-expiry",
      "file": "test/native-single.test.ts",
      "title": "人工接管三次失查后重启手动复核，迟到正成交与滞后持仓不能超补"
    },
    {
      "id": "NATIVE-SHORT-ORDER",
      "severity": "P1",
      "cause": "native-short-maker-preview-order",
      "file": "test/native-spread-strategy.test.ts",
      "title": "持续触发选空腿挂单按多空顺序核实预览，换代拒绝，重新达标仅受理一次"
    },
    {
      "id": "BG-ACK-OWNER",
      "severity": "P0",
      "cause": "bitget-uta-fill-owner-conflict",
      "file": "test/native-spread-timed.test.ts",
      "title": "Bitget 无编号受理后首查异主在发送事务内冻结，不再自动查撤或对冲"
    },
    {
      "id": "BG-UTA-FILL-FLOOR",
      "severity": "P0",
      "cause": "bitget-maker-receipt-regression",
      "file": "test/live-bitget.test.ts",
      "title": "Bitget 无编号回执查到异主、无客户号的正量与拒撤后的活动量均不得丢弃"
    },
    {
      "id": "NATIVE-SECOND-REVIEW",
      "severity": "P1",
      "cause": "native-unqueryable-handoff",
      "file": "test/native-single.test.ts",
      "title": "人工交接后出现异主必须重新确认当前提示，旧请求不能代替复核"
    },
    {
      "id": "NATIVE-REVIEW-ROUND",
      "severity": "P1",
      "cause": "native-stale-handoff-authorization",
      "file": "test/native-single.test.ts",
      "title": "人工仓差确认只属于本轮复核，反向仓、刷新中、限频、失败、重启与同量回归均废弃旧标识"
    }
  ]
}
~~~
