# CrossEx 1000PEPE 成交复核和普通 Maker 资产通知

2026-12-31，R3。最终功能范围 `308461bc..a1059fb8`。[执行约束](../crossex.md#pepe-市价成交复核与普通-maker-资产通知2026-12-31r3)和[诊断字段](../mcp.md#crossex-自动复查诊断2026-12-30r3)适用于新增记录。回滚版本为已发布、附件锁定的 `v0.432.0`。回滚前停发，核实原号、成交和双腿归属，备份配置与账本。无数据库迁移，不清除在途记录或已有争议。

## 证据及边界

- 脱敏满成回报的数量为 50,000，累计金额为 191.4843108，隐含均价为 0.003829686216，原始均价为 0.0038296。按 6,892 份 0.0038296 与 43,108 份 0.0038297 模拟，旧逻辑可复现冲突。模拟分档不代表交易所原始逐笔。
- 待核时的累计检查次数不能归到单一批次。只读数据没有还原每帧资产字段，历史撤单中能避免的数量未知。不能根据数量配平推断原单证据完整。测试不使用真实用户凭据、服务或订单。
- 仅已结清原单的可信逐笔能通过授权收尾的版本检查。发单前的版本锁、唯一写者、同户隔离、价量和持仓身份检查不变。补读只用于保留已挂原号，不能直接授予派单权。只读投影仅允许固定计数键和正安全整数，不暴露资产原文及身份。

## 独立审查和回归

首审两路分查成交与挂单，范围 `f71dde93..b327836d`。两路增量复查 `b327836d..ccbbcbf0`。主线更新后，`git range-diff` 确认 `b327836d`、`ccbbcbf0`、`baa114f4` 与 `31a4ea81`、`d2c61361`、`e08d50c3` 三对补丁完全相同。第三轮 `d2c61361..e08d50c3` 发现回执与首次查单的保护中断，暂停交付、单独重新规划并更新模块说明，改由原单统一管理计时和首撤。重新规划后独立深审 `e08d50c3..f0e81650` 确认交接恢复连续保护，同时发现补读成功后的冷却期缺口。增量复核 `f0e81650..a1059fb8` 已确认关闭，无遗留 P0、P1、P2。

| 编号 | 触发与处理 | 证据 |
| --- | --- | --- |
| CX-PEPE-AVG | Binance 1000PEPE 通用市价对冲满成，须有独立累计金额且满足七位截短。保留正常舍入及更精确的独立约束 | 三组模拟金额、多种到达顺序、错号、错量、改价、改额与缺金额 |
| CX-PEPE-LATE | 核仓时只接纳连续、完整、无争议的本批逐笔写入，随后复核仓位身份 | 普通写入、撤权、换仓及缺逐笔仍停止 |
| CX-TRADE-SOURCE | 已有逐笔逐行保留并核对可信身份，跨组只提供反证 | 旧数据缺凭据、缺方向、无原号、跨组均无法组成授权依据 |
| CX-HEDGE-DISPUTE | 人工复核不得用同量持仓清除已入账的二腿争议 | 重启后保留批次、争议和待核，禁止续发 |
| CX-ASSET-POOL | 多币同值通知也要核对逐币、全户和扣减其他组合预留后的可用上限 | 任一上限不足撤查，余额足够才保留 |
| CX-ASSET-RESERVE、CX-ASSET-MAINT | 补读更新后续核验采用的账户，不放宽原量和原时限。维持保证金高于初始保证金时拒绝 | 新增预留后出现低权益、补读保证金矛盾均撤查 |
| CX-ASSET-DEADLINE | 普通保活被打断时优先处理补读，原号慢查期间的首撤仍有限时 | 第 349 毫秒不撤，第 350 毫秒首撤，已见可信满成时先查原号 |
| CX-ASSET-ACK、CX-ASSET-UNRELATED | 下单回执可能晚于已挂通知，查证可能返回无关行 | 延迟和丢失回执均不重发，查错保留待核，冲突身份不得撤单 |
| CX-ASSET-HANDOFF | 首帧限时贯穿回执、查单和退避，异常退出前仍核实原号 | 连续缺项、失联、快回执、首次慢查、无关行及首撤在途。CX-ASSET-TIMER 另核迟回、去重和再次补读 |
| CX-ASSET-COOLDOWN | 补读成功不抹去已核原号，冷却期内再次缺项立即按同一窗口保护 | 慢查、无关行、身份冲突、满成、写回执在途 |

首审 P2 已更正七位截短与常规舍入的适用范围。CX-ASSET-QUEUE 另覆盖抵押品变价、外币新增、借贷、低余额、L205 失效及补读中满成。自动安全差异扫描工具在两个目录均未能解析 Git 工作树，未生成报告。已通过 Git 核对固定范围，按本地安全审查规则复查账户、身份、授权、反证、撤单与只读输出。

## 验证

- Windows 原生 `pnpm check` 通过。对齐主线后 `pnpm build:web` 通过，后续未改页面与构建输入。专项模拟 14 项通过。原单统一计时后 `pnpm quality:test --risk R3` 选取的 16 个文件通过。最后一次冷却期修复重跑 crossex-generic-recovery-speed、crossex-evidence-facts 和 read-token，98 项全部通过。
- 不使用 WSL、真实服务、实盘探针或线上写入。Linux 全量、浏览器、安装与巡检由独立候选和正式版 CI 验收。

~~~quality
{
  "reviewed": "a1059fb8a4d614fdbf6a4ef3a83ca81ffb3cbc30",
  "findings": [
    {"id":"CX-PEPE-AVG","severity":"P1","cause":"pepe-truncated-hedge-average","file":"test/crossex-evidence-facts.test.ts","title":"CX-PEPE-AVG 满成市价对冲只按独立累计金额兼容七位截短，逐笔、终态两序仍否决真实冲突"},
    {"id":"CX-PEPE-LATE","severity":"P1","cause":"settled-trade-fence-revision","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-LATE 对冲核仓期间仅完整同号逐笔可通过，争议、换仓、插入普通写和撤权均停止"},
    {"id":"CX-TRADE-SOURCE","severity":"P1","cause":"settled-trade-mixed-sources","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-TRADE-SOURCE 早到缺身份、旧库无凭据和同户跨组反证均不能拼成可信逐笔"},
    {"id":"CX-HEDGE-DISPUTE","severity":"P1","cause":"hedge-dispute-position-only-recovery","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-HEDGE-DISPUTE 重启后持仓同量不能清除已入账二腿的真实争议"},
    {"id":"CX-ASSET-POOL","severity":"P0","cause":"maker-pool-portfolio-ceiling","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-ASSET-POOL 抵押币同值回声仍须扣除其他组合预留并核全户和逐币上限"},
    {"id":"CX-ASSET-RESERVE","severity":"P0","cause":"maker-asset-stale-debit","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-ASSET-RESERVE 补读后按最新他组预留核对下一条 USDT 通知"},
    {"id":"CX-ASSET-MAINT","severity":"P0","cause":"maker-asset-maintenance-bound","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-ASSET-MAINT 补读发现维持保证金高于初始保证金须立即撤查"},
    {"id":"CX-ASSET-DEADLINE","severity":"P0","cause":"maker-asset-slow-lookup-deadline","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-ASSET-DEADLINE 缺余额打断保活先补读，原号慢查在途仍按通知后 350 毫秒保护首撤"},
    {"id":"CX-ASSET-ACK","severity":"P0","cause":"maker-asset-before-ack","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-ASSET-ACK 下单回执前已见原号时保护首撤，丢回执仍同窗核单且不重发"},
    {"id":"CX-ASSET-UNRELATED","severity":"P0","cause":"maker-asset-unrelated-lookup","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-ASSET-UNRELATED 缺余额后查到无关行先撤原号并保留待核，身份冲突不得撤单"},
    {"id":"CX-ASSET-HANDOFF","severity":"P0","cause":"maker-asset-ack-lookup-handoff","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-ASSET-HANDOFF 回执与首查间连续缺项或断流须先保护原号，查错和撤单在途均不重发"},
    {"id":"CX-ASSET-COOLDOWN","severity":"P0","cause":"maker-asset-second-notice-after-refresh","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-ASSET-COOLDOWN 补读成功后一秒内再次缺项立即保护原号，在途慢查或无关行均不重撤"}
  ]
}
~~~
