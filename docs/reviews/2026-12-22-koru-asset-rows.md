# KORU 分批开仓逐币核仓与推送

2026-12-22，R3，独立只读规划后按[模块说明](../crossex.md)实施。交付功能范围 `2ed0743d..049d1926`，涉及 `src/crossex/{client,execution,maker-state,open-retry,service}.ts`、`test/crossex-{client,ws}.test.ts`、模块说明和索引。回滚目标为已核实签名与附件的正式版 `v0.352.0`。回滚前停用 ADL 保护和任务，核对保护单与执行原号、成交、对冲、实仓和账本，保留数据及配置。无配置或数据库迁移。

## 证据与边界

截图只证明账户返回多行，不能判断现场币种或余额。[Gate 账户接口](https://www.gate.com/docs/developers/crossex/) 按场所和币种分组，[资产推送](https://www.gate.com/docs/developers/crossex/ws/zh_CN/) 订阅 `!all` 会接收多币种更新。检查范围包括快照、部分读取失败、挂单列表滞留、跟踪被成交或撤单打断、对冲、重挂和批末，以及订阅、批间、原号复查和重连。仅运行中的 Gate 普通 Maker 多、Binance 等股市价空分批开仓可使用逐币核验结果。其他模式、跨币种报价与账户展示继续使用原有规则。

| 入口 | 风险与处理 | 失败回放 |
| --- | --- | --- |
| 账户读取 | 先前一律拒绝多行。现在保留唯一 USDT 主行原有核验，附属行必须逐项为零，不能用净值或折算结果抵消 | 调换位置、同币重复、超长、极小非零、余额与盈亏对消、身份冲突、借款及保证金、非法字段、泄露哨兵 |
| 订阅、批间和重连 | 原先任何资产推送都会改变代次。仅核实无风险的附属帧可跳过，其他帧仍阻断，首次风险保留在任务记录 | 订阅早到、批间断线、重连查询时推送、人工暂停、后续全零帧 |
| 在途与复查 | 附属帧不能供应资金、刷新时间或改变已见反证。读取不全时只复用已有复查权限和次数 | 跟踪 `aux-missing`、`aux-debt`、`late-aux`。严格复查仍核清原号、成交对冲合计及完整账户 |
| 额度与并发 | 开发中发现 USDT 零额度可被汇总覆盖、Gate 部成与负债推送竞态时新读数可能重新放行、行情故障会丢掉同期币种原因。已收紧账户额度和后续对冲权限，同时记录批前行情和账户风险 | 三项反例先失败后通过。确认 Gate 已成交 4 股时撤核余单，不在资金冲突下发新单，保留待核残腿 |

隔离回放从 1,000 股起仓、计划新增 9,000 股、间隔 5 秒、价差 0 bp、滑点 10 bp 开始。已配对 2,000 股、双腿 +3,000 / -3,000 时增加 USDC 和 BTC 全零行，穿插批间推送和断线重连。核清原单后仅新增一单 200 股并等量对冲，进度到 2,200 股，双腿 +3,200 / -3,200。另测部成 4 股后只重挂剩余 6 股，两次对冲分别为 4 和 6 股。

## 独立审查与复核

首审按账户和执行两路隔离上下文只读审查，以下问题来自发布前的静态审查和隔离回放。期间主线新增 ADL，按用户确认保留双方功能并解决私有推送入口和两份文档的冲突。用 `git range-diff` 核对提交，除文档位置和 `connectMaker` 主线包装外，原功能差异一致。

| 审查 | 原固定范围 | 同步主线后 |
| --- | --- | --- |
| 首审 | `51de2c61..ee3df971` | `2ed0743d..3b6c3ab7` |
| 首次修复 | `ee3df971..8df7f091` | `3b6c3ab7..8db1a442` |
| 额度增量 | `8df7f091..9224e55d` | `8db1a442..d2eadfde` |
| 重新对齐与 ADL 集成 | 同步后实施 | `9a88ee08..049d1926` 和主线连接入口 |

| 级别 | 触发与后果 | 处理与证据 |
| --- | --- | --- |
| P0 | 全币种订阅中缺币种的在途帧含非零余额或借款，被误当成 USDT 残帧，后续读取可重开额度 | `8db1a442` 要求明确 USDT，`unknown-debt`、`unknown-balance` 在 Gate 部成后只保留原委托，查撤后转待核 |
| P1 | 主行忽略额外借款、错误的余额、未结盈亏与权益不符 | 按[账户规则](https://www.gate.com/zh/help/crossex/functional/49325)核实仅全仓、无现货委托下的同币关系，REST 与 WS 共用检查。覆盖 `primary-debt`、`primary-equity`、格式错误与微小偏差 |
| P1 增量 | 缺可用额但余额为零，或缺权益但余额和未结盈亏之和已经为零 | `d2eadfde` 对缺项和并发读取保留更严的可用额或权益上限，推算值不补入原始授权字段。覆盖 `primary-implied-zero`、`late-balance-zero`、`late-balance-low`、`late-upnl-low`、`late-equity-low` 和主行缺可用额 |
| P2 | 同期查询超时、挂单终态冲突及资产反证相互遮蔽 | 保存原失败接口与固定类别，核对终态挂单携带的账户快照。覆盖 positions 中断和 open_orders 终态并发 |
| P2 | 订阅未完成就断线，或先缺字段再出现负债，丢失后续原因和时间 | 只保存首条脱敏异常和首个后续明确风险，使用本地接收时刻。覆盖订阅中断、订阅完成、批间、在途四个场景 |

第三轮仍有 P1，暂停原方案并与用户重新对齐，补充独立只读规划。权益 1、初始保证金 44,000、接口声称可用 56,000 且仓位查询超时的替身回放里，先前只看到 USDT 行缺权益，可能在稍后干净读数下继续。`049d1926` 将总权益与初始、维持保证金核对提前到逐币处理前，完整、部分和终态挂单快照共用同一可用上限。缺行、空列表和并发故障都保留硬冲突。两种返回顺序和账户矩阵共三项先失败，修复后通过。

`service.ts` 仍按账户、绑定代次和任务校验，先把符合条件的 ADL 订单交给保护模块，再向原通道透传。补测有无全零附属资产时，首笔 Maker 成交前 ADL 仍可查撤且不新增对冲，批间 ADL 仍暂停并在授权内只减一次。未在真实账户上开启保护。

重新对齐后的独立只读复审核对了 `9a88ee08..049d1926` 和 `2ed0743d..049d1926` 的连接入口。确认完整、部分和终态账户读取的额度否决有效，原单查撤和 ADL 抢占顺序不变，以上问题已闭环，无未决 P0、P1、P2。

Codex Security 工作台未识别 Windows 工作树，未生成工作台报告。通过插件本地工具分别固定 9、7、4、4 个文件并核对变基交集，核对了资金证据、身份、重连、权限、原号和诊断脱敏。未使用 Daybreak。

## 验证

Windows 原生 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 通过。前端没有改动。用 Playwright 现有夹具验证任务记录和 ADL 交互，1280 与 390 宽度均通过，实际新增原因由隔离账本测试核对。

```powershell
node --test --test-concurrency=2 test/crossex-ws.test.ts test/crossex-rpi.test.ts test/crossex-execution.test.ts test/crossex-r3-hardening.test.ts test/crossex-client.test.ts test/crossex-refusal-contract.test.ts test/crossex-multi-pair.test.ts test/crossex-setup.test.ts
node --test --test-concurrency=2 test/crossex-ws.test.ts test/crossex-client.test.ts test/crossex-execution.test.ts
node --test --test-name-pattern="逐币核仓|专户核仓复查|批间完整资产|批间断线|续批边界 .*budget|单一 USDT|并发读取故障|空闲核仓中断|asset-veto|asset.*budget|保证金.*推送|余额.*推送" test/crossex-client.test.ts test/crossex-ws.test.ts
node --test --test-name-pattern="逐币核仓账户风控|逐币核仓权益不足|逐币核仓完整、部分|ADL 跨批推送|ADL 先于第一笔" test/crossex-client.test.ts test/crossex-ws.test.ts
node --test --test-name-pattern="CrossEx 开仓挂单在途时|CrossEx ADL 逐腿排名" web/browser/crossex.test.mjs
```

首轮八文件回归 740 项通过，调整订阅和批前诊断后定向 95 项通过。首审补测时为防旧行为继续等待挂单，在替身意外收到对冲时中止任务，保留发单次数断言。7 项反例先失败后通过，含并发与时序扩展共 12 项通过。第一轮修复后三文件复验 596 项通过。第二轮修复的 6 项反例先失败后通过，受影响定向复验 111 项通过。同步主线后额度与 ADL 定向 8 项、浏览器 2 项通过。最终代码 `049d1926` 再跑上述八文件回归，777 项全部通过，零跳过。不同轮次有重叠，未相加。其余复用未受影响的结果。全量和 Linux 验收由最终提交的主线 CI 执行。未使用 WSL、探针、真实服务、实盘、SSH 或部署。
