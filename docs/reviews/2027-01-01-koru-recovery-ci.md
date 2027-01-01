# 2027-01-01 统一账户空仓、KORU 拒后恢复与 CI 耗时

## 结论和范围

本批按 R3 审查。基线 `f1c0ef21`，最新功能提交 `f4cad007`。先按模块记录边界，使用隔离账户替身、故障注入和独立只读审查。主线合入 DEX 拆分后无冲突同步，`git range-diff` 确认前六个提交与 `b1f017c6..36f107bd` 补丁一致。没有实盘请求、历史改账或服务器操作。

| 范围 | 固定审查和处理 |
| --- | --- |
| [Bitget 四腿](../exdiv-arb.md) 与 [原生跨所](../native-spread.md) | `607ef099` 首审共享仓位读取器和三个测试文件。独立增量复核 `eff83ce4..b870435f`，P0 已修。P2 跨批合约上限另补 `5ce6eecc`。独立核对 `f0c0a27d..f4cad007` 只改引擎测试替身。 |
| [CrossEx](../crossex.md) 账本、原号复核、持仓依据、拒绝提示与两组否决测试 | `eff83ce4` 首审。分别隔离复核 `b870435f..c6fb8e34` 和 `3f815815..4a8a670a`，修复下列问题。最后一行测试修正见 `14ec6c5b`。 |
| [CI 分片和分组安装](../ci.md) | R2，独立审查 `5ce6eecc..3f815815`。安装脚本仅调整测试沙箱。完整模式仍顺序执行，分组模式汇总各子进程失败。P3 历史用例链接随拆分更新。 |

## 缺陷与回放

- P1 #303。显式空数组未核对晚到实仓。以持仓响应到达时的时钟窗口核对同绑定证据，最后等待后再次确认。四腿保留原归属和未决，正常显式空数组不补资产请求。
- P0 UTA-FILTER。非空列表只含其他合约或目标零仓时也会被筛为空。旧版交接成功、查无被归档，改后均待核。正常仅有其他合约可交接。跨批累计超过 2,000 个合约时验证折叠后同毫秒仍拒绝，更新后恢复。
- P1 #302。拒单或已核零后只收到一次正成交，账本和备用标记均写失败再重开，旧版四个自动场景均多发一单。原号默认待核，干净关闭记录仅消费一次。空历史及滞后实仓均不能恢复发送。覆盖自动补齐、只减、[手动续等和平衡](../../test/crossex-koru-veto-balance.test.ts)、单写失败及异户同号对照。
- P0 CX-VETO-IDENTITY。两读同版本仍可能是同时换入的另一仓。核对原批身份、撤权和仓位反证，首次建空限制在原号发送到终态之间。
- P0 CX-VETO-PAGE。逐笔只过滤当前原号会漏掉同页其他成交。先登记同户读取并逐行否决，其他原号保留争议。跨组测试独立验证反证落账和真实组合投影拒绝，不能据此跨组认领。
- P0 CX-VETO-PROTOCOL。定向核单和逐笔中的 ADL 或双向模式必须留下身份冲突。初修只能拒绝当次，复审复现重启后省略字段仍能误记，现已覆盖正成交、核零和普通拒单对照。
- P1 CX-VETO-RESUME。补记后未保存首空身份，无法续补。身份与更正同事务入账，重启仍只计 4 股，明确重新授权仅发余下 6 股。
- P1 CX-VETO-FLAT。最后只减把两腿平空后交易所省略持仓版本。非零腿仍要求版本与身份，最后一笔全平仍核对原号、逐笔、两次完整现场和结算投影，重启不重复入账。

## 验证和回退

Windows 原生执行 `pnpm check`、`pnpm quality:plan --risk R3`、`pnpm quality:test --risk R3`、`pnpm build:web`。Bitget 定向 113 项通过，另补上限用例通过，5 项 POSIX 权限检查交由 Linux。CrossEx 首轮相关 653 项通过，增量只重验受影响路径。全平替身一度漏掉旧 Gate 卖出钩子，调整后两组拒单、证据与原号 302 项通过。复用未变的 Playwright 桌面和手机 60 项结果，拆分前后 53 项顶层测试内容一致。

[首轮候选](https://github.com/hxx344/trading-platform/actions/runs/53151911448) 的专户开平回放在 Linux 和 Windows 均进入待核。模拟交易所时间固定，持仓校时却使用真实单调时钟。仅在[该场景](../../test/exdiv-bitget-koru-engine.test.ts)中统一时间来源，每次持仓回报推进 1 毫秒，保留全部实仓、原号、身份及负向断言。三项 UTA 引擎测试通过，变更后重新执行完整候选。

#155 以主线运行 `52928000424` 的 172 秒为初始观察，浏览器最慢 169 秒。同步静态权重并拆分最长文件，保持预算、超时和失败门禁。同步主线后另有三个 DEX 新测试，沿用缺省权重及主线动态更新。全量分片、Linux 安装与 systemd 按候选与主线流程验收，持续达标由耗时审计判断。

#287、#288 旧 OKX 执行器已移除。核对[存量处置](../exdiv-arb.md)和隔离接线测试，未取得生产旧库与交易所原号证据，继续保留占用及开放跟踪。

可回退到同步后的正式版 `v0.437.2`。原方案基线为 `v0.437.1`。均须先停发，逐户核清未决、拒后原号与实仓，备份最新账本。旧版缺少本批防护，未核清前维持隔离并暂停交接、归档及恢复。CI 调度可单独恢复旧文件。

~~~quality
{
  "reviewed": "f4cad00727d5c22bf18f619b0e226f543e15138c",
  "findings": [
    {
      "id": "#303",
      "severity": "P1",
      "cause": "tp-bitget-uta-empty-list-ordering",
      "file": "test/exdiv-bitget-koru-orders.test.ts",
      "title": "L039 Bitget UTA 显式空列表后策略单等待期间出现实仓，禁止归档原号"
    },
    {
      "id": "UTA-FILTER",
      "severity": "P0",
      "cause": "bitget-uta-filtered-position-race",
      "file": "test/exdiv-bitget-koru-uta.test.ts",
      "title": "UTA-FILTER 四腿只见无关合约或目标零仓时仍复核并发实仓，原归属整批保留"
    },
    {
      "id": "#302",
      "severity": "P1",
      "cause": "tp-cx-koru-veto-double-write",
      "file": "test/crossex-koru-veto.test.ts",
      "title": "CX-VETO-RESTART 迟到成交与备用标记均写失败，重启遇空历史及旧仓不得换号补齐"
    },
    {
      "id": "CX-VETO-IDENTITY",
      "severity": "P0",
      "cause": "koru-correction-position-ownership",
      "file": "test/crossex-koru-veto.test.ts",
      "title": "CX-VETO-IDENTITY 核零补记拒绝同量换仓、原仓否决及异常终态"
    },
    {
      "id": "CX-VETO-PAGE",
      "severity": "P0",
      "cause": "koru-correction-sibling-trades",
      "file": "test/crossex-koru-veto.test.ts",
      "title": "CX-VETO-PAGE 人工更正逐笔整页保留同批与同户其他组合的拒后反证"
    },
    {
      "id": "CX-VETO-PROTOCOL",
      "severity": "P0",
      "cause": "koru-correction-mode-conflict",
      "file": "test/crossex-koru-veto.test.ts",
      "title": "CX-VETO-PROTOCOL 原号或逐笔的异常模式在重启后仍否决省略字段的回报"
    },
    {
      "id": "CX-VETO-RESUME",
      "severity": "P1",
      "cause": "koru-correction-first-short-basis",
      "file": "test/crossex-koru-veto.test.ts",
      "title": "CX-VETO-BOOK 原号正成交须逐笔齐全且仓位追上，核零更正与拒单补记均只结算一次"
    },
    {
      "id": "CX-VETO-FLAT",
      "severity": "P1",
      "cause": "koru-correction-flat-account-version",
      "file": "test/crossex-koru-veto.test.ts",
      "title": "CX-VETO-FLAT 最后一笔只减回补成交后双读全平，缺少持仓版本仍可一次结清"
    }
  ]
}
~~~
