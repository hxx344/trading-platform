# 2027-01-02 原生跨所 Bitget 平仓核单与升级恢复

## 范围与证据

本次为 R3。独立只读首审覆盖 `85614dfa..ce37c058`，两次独立增量复审分别覆盖 `ce37c058..7172366f` 和 `7172366f..305e568a`。变更涉及 `src/live/bitget-uta.ts`、`src/live/bitget.ts`、`src/legs/executor.ts`、下表两份测试、[原生跨所](../native-spread.md)、[执行器](../executor.md)、模块索引和 L212。维持四腿账户及开仓原有方向约束。无表结构、下单参数或服务器配置变化。

复现依据是平多首腿收到受理编号，查单报方向不符，五次撤单后仍未确认。真实报文、成交与余单未知。按 [Bitget 订单管理](https://www.bitget.com/zh-CN/docs/catalog/trading/order-management)与[交易方向枚举](https://www.bitget.com/zh-CN/docs/uta/enum)核对单向只减语义，替身覆盖平多卖出和平空买入的原仓及买卖方向回显。核单仍校验单向全仓、原号、客户号、合约、委托参数和逐笔合计。

| 问题 | 处理与失败路径 |
| --- | --- |
| BG-CLOSE-SIDE · P1 | 旧解析器遇按买卖方向回显的平仓单会拒绝已撤或已成回报。仅对原生只减请求兼容，方向未知、开平冲突、异主、逐笔矛盾继续拒绝。 |
| BG-CLOSE-RECHECK · P1 | 持锁旧单复用原执行循环。仅对旧版已交接且用尽次数的未决只减单补一次最多三次的查询。未接管的五撤旧单，按两种方向回放零撤、部分撤和满成，重启两次始终只有一笔首腿，未发对冲，保留人工处理与锁。 |
| 首审 P0-1 | 在校验开平方向前先保存可信的累计成交量和时间下限。逐笔暂空时后续旧零撤不得覆盖正量。 |
| 首审 P0-2 | 复核时首次写入成交事件或下限失败，按同一次交接、原单归属和写者租约单独补存证据。重启后旧零撤仍待核，可靠终态才入账。 |
| 首审 P1-1 | 已交接且尚有剩余次数的旧单保留原退避和剩余次数。等原户可用再预记次数。查询中途换户的回报作废。 |
| 首审 P2-1 | 补足仅有客户号的查无、迟到成交与重启回放。查无不能改为未送达，重启不能恢复次数。 |
| 复审 P0 · BG-CLOSE-PLACE-CANCEL | 无编号受理和撤后查询抛出成交下限时，改为复用同一补存函数。两处故障注入分别看到受理时丢失原号、撤单时丢失正量。修复后重启仍拦截新时标零撤。原生执行器的 `placePrepared` 和 ADL 均用 `ackOnly`，有编号时另行按原号查询。 |

按 Codex Security 差异审查流程本地核查交易边界。工作台检查可解析 Git 基线，但启动扫描时提示无法识别非裸工作树，未生成扫描报告。沿直接调用路径追踪原请求、查询凭据绑定、报告校验、首次写入失败和人工接管路径。复核不会恢复下单授权、重复入账或签发仓差确认。旧单后续核清仍保留人工处置记录，迟到正量继续等待实仓复核。

独立首审列出的两项 P0、一项 P1 和一项 P2 已在第一轮增量复审逐项核对。该轮另发现受理与撤后查证的同类遗漏。第二轮增量复审确认两处仅补存证据，不重发或记为已成交。无未决 P0、P1 或 P2。

## 验证与回退

- Windows 原生执行 `pnpm quality:plan --risk R3`、`pnpm quality:test --risk R3` 和 `pnpm build:web`。增量修改后复跑 `pnpm check` 及受影响的七个文件。前端输入不变，复用构建结果。
- `node --test --test-concurrency=3` 覆盖 `test/` 下的 `executor`、`native-single`、`native-spread-timed`、`live-bitget`、`trading-faults`、`exdiv-bitget-koru-clients`、`exdiv-bitget-koru-uta` 七个 `.test.ts` 文件。281 通过，5 项 POSIX 权限测试交给 Linux CI。三项首审阻断场景均先复现失败再通过。最后两处异常补存修改后重跑 `pnpm check` 和前五份单测，230 通过，5 项 POSIX 权限用例由 CI 验收。四腿独立连接器与输入未变，复用上轮结果。
- 未接入实盘，未升级服务器。候选和发布依照[发布流程](../release.md)核验。回退到已发布的 `v0.437.4` 前停止新增交易，核清原号成交、余单和两所实仓并备份账本。旧版方向校验可能再次卡住。

~~~quality
{
  "reviewed": "305e568ad008264cb7cc6e12014f547a3881e667",
  "findings": [
    {
      "id": "BG-CLOSE-RECHECK",
      "severity": "P1",
      "cause": "bitget-legacy-close-recovery",
      "file": "test/native-spread-timed.test.ts",
      "title": "Bitget 已交接的旧平仓原单复核耗尽后只补一轮，重启不重置次数也不重下单"
    },
    {
      "id": "BG-CLOSE-ACCOUNT",
      "severity": "P1",
      "cause": "bitget-close-handoff-budget",
      "file": "test/native-spread-timed.test.ts",
      "title": "Bitget 旧平仓原单剩一次查询时等原户，换绑丢弃迟到回报，重启不再分配次数"
    },
    {
      "id": "BG-CLOSE-WRITE",
      "severity": "P0",
      "cause": "bitget-close-receipt-write",
      "file": "test/native-spread-timed.test.ts",
      "title": "Bitget 已交接旧原单正成交或下限写入中断，重启后旧零撤不能结清"
    },
    {
      "id": "BG-CLOSE-SIDE",
      "severity": "P1",
      "cause": "bitget-one-way-reduce-direction",
      "file": "test/live-bitget.test.ts",
      "title": "Bitget UTA 单向平多平空按原号核对两种方向回显，零撤、部分撤和市价全成都只记实际成交"
    },
    {
      "id": "BG-CLOSE-FLOOR",
      "severity": "P0",
      "cause": "bitget-close-detail-floor",
      "file": "test/live-bitget.test.ts",
      "title": "Bitget 平仓详情报正量但开平冲突且逐笔暂空，保留成交下限挡住随后旧零撤"
    },
    {
      "id": "BG-CLOSE-PLACE-CANCEL",
      "severity": "P0",
      "cause": "bitget-close-exception-floor-write",
      "file": "test/native-spread-timed.test.ts",
      "title": "Bitget 平仓受理查单或撤单带回成交下限，首写中断后仍拒绝新时标零撤"
    }
  ]
}
~~~
