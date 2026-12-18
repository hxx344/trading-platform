# 交易平台的策略、执行与模块重构方案

设计基线为 2026-12-03 的 `v0.158.0`（`6117836`）。各批完成后的共同基线为正式 `v0.166.2`。本轮补齐公开采集归属、按宿主装配能力，以及各执行域的原请求号受理与结果查询。四个常驻服务继续按既有权限运行。第 5 至 8 节保留已发布版本的实施与验收记录，包括 C1 当时在执行面运行的筛选样板。第 9 节记录本轮逐项验收。

## 1. 重构要解决的问题

用两个日常需求验收这次重构。新增一个“跨所价差持续 30 秒才开仓”的策略时，开发者应当只增加判断、参数、状态和一处装配，直接复用已有双腿执行器。新增一个资金费排行榜时，模块应当能独立取数、保存检查点、展示结果，运行时只获得读取能力。

现有实现已经给出了合适的改造起点。

| 主线上的事实 | 设计取舍 |
| --- | --- |
| 原生股票与 ETF 永续接入改动了 17 个 `src/` 文件，涉及合约识别、场所连接器、筛选和执行器。[历史变更](https://github.com/hxx344/trading-platform/commit/c66f937) | 按场所提供标的映射和合约规格。某业务能否交易该标的、是否与专用模块争用持仓，由业务与执行域判定。 |
| Var 逐笔录制与分场所开关只改了 4 个 `src/` 文件，但录制设置仍由同时承接实盘的引擎编排。[历史变更](https://github.com/hxx344/trading-platform/commit/50aba2c) | 利用已有的 DEX 部署边界，在进程内分开录制、策略判断和实盘执行。以后新增录制来源，应能独立验证采集与落盘。 |
| 按文件检查 `src/` 的 462 个 JS/TS 实现文件，剔除纯类型引用、计入字面量动态导入后，互相可达的文件集中在两组：资产账本的 `store/sync`，以及工作台导入助手的 7 个文件。`native-spread/rules.ts` 对执行器的反向引用仅用于 `PairPreview` 类型。[资产同步](../src/asset/sync.ts) · [原生规则](../src/native-spread/rules.ts) · [导入公共函数](../src/service/import-shared.ts) | G、H 两批已解除这两组循环，原生规则由服务入口注入执行器。目录互引可用于发现职责重叠。检查新增运行时循环、发布影响和类型耦合时，分别使用对应证据。Worker 和外部脚本单独记入运行入口。 |

## 2. 目标架构与部署归属

按业务组织模块，按权限向模块提供能力。模块是能被配置、运行、停用和观察的业务单元，可以提供筛选、告警，也可以包含多条交易策略。策略负责一次判断。模块的运行代码负责调度、持久化和跟踪结果。执行域指有权受理某类交易、使用相应凭据、写执行账本并在重启后接管的代码和进程。

四个常驻服务通过本机协议协作。浏览器先到控制面，执行面处理会话并将写操作交给有权受理的业务域。行情进程持有公开采集、资金费率排行、Var 与 EQN 的采集状态，以及 Var 的限流期限。DEX 持有自己的场所签名与执行账本。导入、模块开关与更新请求由相应服务写入受控交接目录，root 助手负责认领和写回。

```mermaid
flowchart TB
    accTitle: 四个常驻服务的调用和权威状态
    accDescr: 浏览器访问 control。control 把会话和业务请求转发 executor。executor 通过本机 IPC 读取 market 的公开数据并访问 dex 的执行服务。配置与更新通过受控目录交给 root 助手。
    Browser["浏览器"] -->|页面和 API| Control["control<br/>页面资源与 HTTP 转发"]
    Control -->|本机 HTTP| Executor["executor<br/>会话、主 SQLite、ASTER 与 MEV"]
    Executor -->|启用声明与公开数据 IPC| Market["market<br/>盘口、资金费排行、Var 与 EQN"]
    Executor -->|业务 IPC| Dex["dex<br/>独立 SQLite 与场所签名"]
    Executor -->|导入及模块开关交接| Helpers["root 导入与更新助手"]
    Control -->|更新交接| Helpers
```

| 现有运行单元 | 当前职责和权限 |
| --- | --- |
| `control` | 提供浏览器入口、页面资源和在线更新交接，按本机协议转发请求。执行面校验会话，各执行域受理自身交易请求。[控制面](../src/control/main.ts) · [执行面 HTTP](../src/http.ts) |
| `market` | 由专用服务账户运行。公开行情、历史、快照和资金费率排行，以及 Var 标的筛选、EQN 快讯和异动由本进程采集。Var 向执行面提供公开标的目录和限流期限。主配置、账户凭据和执行数据目录受服务权限隔离。[行情装配](../src/market/modules.ts) · [公开采集](../src/market/observer-data.ts) · [服务单元](../deploy/trading-platform-market.service) |
| `executor` | 处理页面会话、只读令牌、业务装配和公开读投影。主租约和主 SQLite 承载通用双腿；ASTER 划转、ADL 与 GTX 拆单已在 v0.244.0 下线，主库迁移 3、4 的表与拆单库保留不读写。期权、Ondo 和 MEV 保留各自的受理、凭据和结果核对方式。原油、海力士和金油沿用各自的交易政策。[服务入口](../src/service/main.ts) · [执行模块](../src/service/executor-modules.ts) · [配对下线](pair-removal.md) |
| `dex` | 用独立服务账户和状态目录装配 DEX 采集、录制、策略与执行。专用 SQLite、场所凭据、签名、在途意图和持仓核对由 DEX 持有。执行面按本机协议访问。[DEX 服务单元](../deploy/trading-platform-dex.service) · [DEX 协议](../src/dex/protocol.ts) |
| 安装、导入与更新助手 | 按已有权限处理配置、迁移及独立组件激活。常驻服务通过交接接口提交请求，root 助手核对入口和文件权限后处理。[模块导入](module-import.md) · [系统更新](update.md) |

OKX 原有的 `depositCatalog` 和 `depositBook` 向 market 提供受限的合约、币链入金资格和时效投影。真实充值地址、账户凭据和资产账本由 executor 持有，并在执行时作最终校验。Var 和 EQN 的采集使用公开来源和公开资金费读取。[原有监控投影](../src/service/remote-monitor.ts) · [充值证明](../src/service/chain-arb-ledger.ts)

第一轮在这四个常驻服务中显式装配模块。随 `executor` 打包的策略，即使源码已独立，发布时仍可能重启 `executor`。当出现“执行器持续运行期间必须独立发布策略”的需求，再单独设计策略进程和跨进程受理协议。

## 3. 新策略和新模块怎么接入

| 扩展类型 | 由新模块提供 | 平台提供 |
| --- | --- | --- |
| 筛选、监控、排行榜 | 数据选择、指标、自己的检查点、视图或告警 | 已授权的只读数据接口、时钟、存储工具、模块启停 |
| 沿用现有成交方式的新策略 | 触发与退出条件、参数、策略状态、意图理由 | 快照、调度、所属执行器的受理及结果查询、持仓归属检查 |
| 新交易场所 | 按需求实现公开行情、账户只读或交易写入适配器，给出场所标识、合约单位、步长和能力 | 现有业务按显式能力接入。只读支持可先上线，写入需另行验证订单身份与结果核对 |
| 新成交或结算方式 | 本业务特有的执行契约和恢复流程，例如期权 RFQ 的报价到期，或链上交易的回执与重组 | 公共读取、精度、时间、审计和模块生命周期。[期权](options.md) · [链上执行](mev.md) |

**策略判断。** 输入是带时刻的快照、已确认持仓、策略状态、参数和判定时刻。输出是“继续观察”或带理由的业务意图。以“持续 30 秒”为例，参数和持续区间归策略，报价过期或连接换代时中断计时。在回放中注入历史快照与时钟，用同一段判断比较触发时刻和意图。实盘凭据和交易连接器只交给所属执行域。

实际宿主先核对工厂的 `owner`，再按能力声明检查必需、可选与禁止的绑定。接入模块时登记其最小读取器、写回调和生命周期。HTTP 方法、路径、页面标志、开关键和配置归属都在启动时核对。错误宿主、重复路由、无效绑定或缺失必需能力会使该次装配失败，已启动资源随之清退。[宿主校验](../src/module-capabilities.ts) · [执行模块合同](../src/executor-module.ts) · [路由注册](../src/module-routes.ts)

- `market` 装配公开盘口、资金费率排行、Var 与 EQN 的采集和检查点，并提供期权和 Ondo 使用的公开行情操作组。
- `executor` 装配原油、海力士、金油、原生跨所、资产、资金费组合、期权、Ondo 与 MEV 的业务。监控与排行、Var 筛选、EQN 快讯和 DEX 的页面入口在此处理会话和授权转发。Variational 会话续期登记一次。
- `dex` 装配自己的行情、录制、签名和交易执行。受控的页面与状态查询经 executor 转发。

HTTP 宿主管理 Origin、会话与写请求标记、只读令牌白名单和脱敏、体积上限、展示缓存、断连与流式传输。共享执行入口、运行状态、日志、通知、导入和更新仍由宿主提供，优先匹配其固定路由。业务以普通或参数路径注册处理器，可声明未知子路径的响应、较大的输入上限和发送前复核。配置已有 root 助手认可、模块已有会话或令牌授权时，登记路由复用原权限。新增授权仍须明确修改白名单及相关配置合同。[执行面 HTTP](../src/http.ts) · [公共执行接口](../src/http-execution.ts) · [只读令牌](mcp.md)

Var 筛选在 `market` 使用公开资金费率和公开标的源。执行面只读取当前连接代次的公开目录，给原生跨所提供标的列表与详情。EQN 由 market 采集，执行面继续按现有会话、开关和只读令牌权限提供页面，Var 关注列表写操作仍要求会话和页面请求标记。未配置 market 的本地预览可直接采集。已配置 market 时，同一连接代次明确不支持该操作才启用旧版采集；普通断链返回暂不可用并清除旧目录。资金费率排行继续由已配置合约价差的监控模块登记，页面通过会话读取。停用或未配置时返回 404，暂停时返回 423 并作废在途应答，排行上游断开或不兼容时返回 503。[Var 标的筛选](var-screener.md) · [EQN 快讯](news.md) · [观察桥](../src/service/observer-bridge.ts) · [排行转发](../src/service/funding-ranking.ts)

配置和启停使用固定的配置声明、现有设置页和导入命令。root 助手从受控交接读取固定模块键。执行账户、期权和 Ondo 各自报告仍需处理的任务，例如期权启动失败时仍须核对旧委托。模块可暂停新信号，在途任务由原执行方核对。工作台的配置和数据继续通过现有导入路径接入。[配置声明](../src/service/module-config.ts) · [忙碌判断](../src/service/module-guard.ts) · [模块开关](module-switch.md) · [导入流程](module-import.md)

**数据与权限。** 公共行情、私有账户读取、交易写入分开装配。快照保留场所、合约及单位、来源时间、接收时间和适用的连接代次。交易执行在发送前按场所能力复核新鲜度、账户绑定和数量约束。展示可以保留带过期标记的旧值。行情重连会使上一代盘口失去交易资格，资产账户撤权也可能让有效期内的充值证明失效。网页会话、只读令牌和本地回放各走自己的既有权限入口。[盘口复核](../src/service/market-books.ts) · [充值证明核验](../src/service/chain-arb-ledger.ts) · [只读令牌](mcp.md)

## 4. 策略与交易执行的交接

即时开仓是现有和新建原生规则的默认选项。持续开仓按单调时钟计算 30 秒，并持续核对双腿报价的时效、来源进度和连接代次。受理前再核对二次预览实际使用的两腿报价。每腿报价首次通过检查时确定单调时钟期限，重传沿用原期限。在同一时钟基准和行情连接内，收包时刻倒退会拒绝开仓。识别到墙钟回校准时清空持续窗口，两腿新报价通过校准检查后重新计时。小幅校时造成旧时钟基准提前到期时，只有两腿来源和收包时刻都推进才启动这一步。二次预览逐腿观察时钟，预览遇到校时断点便放弃该次触发。两种判断共用原生规则的账户、方向、持仓和预算复核，二次预览后按原请求号提交。持续开仓在事务首笔写入前再次核对时钟代次及两个报价期限，以同一次墙钟采样记录任务和受理回执。任务、合约锁、受理回执和规则在途登记在执行主 SQLite 的同一写事务内提交。应答不确定时按原预览、请求号和会话查回执，再以任务编号读取结果。[开仓判断](../src/native-spread/strategy.ts) · [执行交接](../src/native-spread/execution.ts) · [规则运行](../src/native-spread/rules.ts)

```mermaid
flowchart TB
    accTitle: 两种原生开仓策略共用受理与执行
    accDescr: 即时和持续 30 秒开仓共用规则复核和二次预览。受理任务和规则在途登记一起写入主 SQLite，双腿状态机按已受理任务推进。
    Immediate["即时开仓"] -->|开仓信号| Rule["原生规则<br/>复核与二次预览"]
    Sustained["持续 30 秒开仓"] -->|开仓信号| Rule
    Rule -->|原预览与请求号| Accept["原生执行受理"]
    Rule -->|登记规则在途| Ledger[("执行主 SQLite")]
    Accept -->|任务、锁、受理回执| Ledger
    Ledger -->|已受理任务| Legs["双腿任务状态机<br/>发送、查撤、结算、接管"]
```

生产、模拟和 canary 经同一入口使用四个业务模块声明的执行政策。原油按两腿共同桶数取量和分批，海力士和金油按等名义金额折算。海力士提供调平和归属核对，金油从成交历史汇总持仓，原生跨所绑定手工持仓归属、规则生命周期和启停回执。通用状态机统一办理事务内确认、合约锁、发送复核、补对冲及接管。四项任务共用执行主账本，原油规则另有进度库并沿原编号恢复确认。DEX 保有独立场所凭据、签名、写者和执行账本。[执行模块目录](../src/execution-entry-modules.ts) · [装配入口](../src/executor.ts) · [通用状态机](../src/legs/executor.ts)

| 场景 | 实施时须保留的语义 | 故障验收 |
| --- | --- | --- |
| 原生跨所规则与任务共用 SQLite | 受理任务与登记规则在途状态在同一写事务中提交。账户锁、持仓归属和请求去重由执行侧检查。[原生规则](../src/native-spread/rules.ts) | 在两次写入之间中断，两者一起回滚。同账户同合约两条规则争用时，受理结果与当前归属规则一致。 |
| 原油规则与执行器分属不同账本 | 规则先持久化请求号、预览号和账户绑定，再确认任务。丢失应答后沿原编号恢复确认或查询。[原油规则](../src/oil/rules.ts) | 在执行器已受理但规则尚未记录结果时重启，规则能找到原任务，任务数量不增加。 |
| 交易所写入和跨进程转发 | 执行侧区分确定未发出、明确拒绝、结果未知。已发送且丢应答的写请求按原订单身份核对。场所缺少可靠查询依据时进入已有的人工处置流程。[执行器](../src/executor.ts) · [DEX 转发](../src/dex/ipc.ts) | 覆盖订单已记 `sending`、首腿部分成交、应答丢失和写者换代。旧写者失去写权，新写者核对原单后才推进剩余动作。 |

## 5. 实施批次与完成条件

每个子批先固定受影响行为和上一稳定版本，再选相关检查。A 批的实现见第 7 节。改变交易资格、凭据、写权、数据库结构或部署激活的子批按 R3 单独审查。[分级与审查规则](code-review.md)

| 批次 | 改动范围 | 交付与验收 |
| --- | --- | --- |
| A · 依赖与发布基线 | 在测试中区分值导入、类型引用与字面量动态导入。记录 Worker、Python 子脚本、只用于本地预览的读取器、root 助手。既有例外登记具体引用与原因。 | 拦住新增文件级运行时循环和底层对业务实现的反向依赖。沿用 DEX 隔离打包用例，源码指纹与安装激活条件分别列出。仅增加边界测试为 R1，更改打包归属或服务激活另立子批。[打包规则](../deploy/component-digests.mjs) · [安装验证](../deploy/test-install.sh) |
| B · 公共读取 | B1 为原油、海力士、金油各装配一个公共双腿读取器。B2 让筛选器、实盘连接器和原生价差详情复用 Var 公开目录解析。（原 B3 对应的共用筛选设置已随对应模块一并下线。） | B1 已覆盖按腿回退 REST、源时间倒退、跨轮应答、连接换代和读超时。B2 已核对来源与接收时刻、资金费和 OI 单位、缺失值及报价分档。[读取器](../src/dual-leg/market-reader.ts) · [Var 解析](../src/vendor/variational-stats.ts) · [B3 历史审查](reviews/2026-12-03-architecture-b3.md) |
| C · 模块接入样板 | C1 将 Var 标的筛选的视图、目录读取和后台循环装配成一个只读模块。C2 将原生跨所的即时开仓判断接回生产规则，与 C1 离线回放共用。持续 30 秒触发作为离线样例。 | C1 已覆盖限流期限重启恢复、停用后的迟到应答和检查点损坏。C2 已分别核对两类时戳、连接换代、两条规则争用同一账户合约，以及受理后规则登记失败的同库回滚。[只读模块](../src/service/var-screener.ts) · [策略回放](../test/native-spread-strategy-replay.test.ts) · [C2 审查](reviews/2026-12-03-architecture-c2.md) |
| D · DEX 内部分工 | D1 单独装配逐笔录制。D2 让定时采样、盘口推送和固定样本回放共用持仓回归平仓门槛。D3a 提取未决订单恢复证据，D3b 分开状态机落库、委托发送交接与场所适配器签名发包。 | D1 已覆盖录制启停、线程退出、重启续录和断档。D2 已对照时间衰减、加权基线和首次触发。D3 已验证并发减仓部分成交后重开 SQLite、换账户保留未决委托、混合 xyz/io 发送顺序和相邻版本接续。[D2 审查](reviews/2026-12-03-architecture-d2.md) · [D3a 审查](reviews/2026-12-03-architecture-d3a.md) · [D3b 审查](reviews/2026-12-03-architecture-d3b.md) |
| E · 原生执行器 | E1 提取两腿和四腿预览的分批计划。E2 提取同库受理。E3 分开委托推进与连接器启动，E4 分开查单证据与中断判定。执行器保有写者租约、准入、结算和对冲推进。 | E1 已覆盖严格拆分失败、平仓缩批及数量。E2 已验证四腿第二组失败回滚、累计名义、原生规则同事务和上一版受理回执。E3/E4 已验证发包前失去写权、迟到查单、部分成交对冲、接管事务回滚及相邻版账本。[E1 审查](reviews/2026-12-03-architecture-e1.md) · [E2 审查](reviews/2026-12-03-architecture-e2.md) · [E3 审查](reviews/2026-12-03-architecture-e3.md) · [E4 审查](reviews/2026-12-03-architecture-e4.md) · [执行语义](executor.md) |
| F · 入口与部署助手 | F1 让安装探针和 root 更新助手共用独立的更新交接模块。F2 让执行面与 root 导入助手共用请求和回执，认领与写回只由助手加载。F3 分离设置页导入与在线更新的 HTTP 分派。 | F1 已核对双向请求、同编号回执及更新中断。F2 已核对预览、导入、模块开关和中断恢复。F3 已覆盖分离部署与相邻包、只读令牌、旧回执和构建指纹拒绝。Ubuntu CI 验证安装、独立升级与回退。[F1 审查](reviews/2026-12-03-architecture-f1.md) · [F2 审查](reviews/2026-12-03-architecture-f2.md) · [F3 审查](reviews/2026-12-03-architecture-f3.md) |

A 建立发布影响的基线。C 已用生产策略和额外离线策略验收接入方式，E 从已验收的策略交接处开始。D 沿 DEX 的独立边界分批推进。F 随对应的入口迁移收尾。

### v0.166.0 候选的实现与验收

联合代码候选为 `c6f9ce1`，已通过 Windows 原生 `pnpm check`。原生策略、回放、正常入口与架构守卫 99 项通过，执行器与四腿 115 项通过，两组均零失败、零跳过。资金费率、启动装配和网页文件沿用各自已验证的固定差异和构建证据。小幅校时恢复 P1 和最终报价到期 P0 已通过独立复核并关闭。

`42f06b6` 的 Ubuntu 候选 CI 完整安装、八个测试分片和七组真实 systemd 场景全部通过。七组场景覆盖迁移与导入、行情与 DEX、控制与执行、换端口、新旧拓扑、损坏的降级及部署记录修复。组件激活、独立升级和失败回退在一次性运行器上用候选源码构建的 `v99.1.x` 测试包和项目固定的旧版样例验证。[候选 CI](https://github.com/hxx344/trading-platform/actions/runs/47127242316) · [系统验收用例](../deploy/test-platform-systemd.sh)

| 工作包 | 已有证据 | 交付验收 |
| --- | --- | --- |
| 执行服务模块装配 | 中央 61 项通过，核对模块开关、Var 和快讯的启停、权限与脱敏。执行服务入口配本机行情替身覆盖排行 404 且无 IPC、503、200、暂停后的 423 与迟到应答。重复装配失败后资金费组合库关闭，同目录可重试并正常停服。[装配审查](reviews/2026-12-03-architecture-modules.md) | Ubuntu 的迁移与导入、控制与执行场景通过，覆盖安装后的服务启动和控制面与执行面的交接。[迁移与导入](https://github.com/hxx344/trading-platform/actions/runs/47127242316/job/144327049603) · [控制与执行](https://github.com/hxx344/trading-platform/actions/runs/47127242316/job/144327049545) |
| 公开行情与资金费率排行 | `7747f45` 的 69 项定向测试通过，覆盖 Bybit 目录换代、旧协议、重启和执行服务路由。等源时修复摘入 `b1551f1` 后，排行、共享合并与架构 53 项通过。独立复核关闭全部市场 P1。`pnpm build:web` 通过，复用作者的 1280 和 390 宽度浏览器结果。[排行审查](reviews/2026-12-03-architecture-market-ranking.md) | Ubuntu 组件场景核对 market 状态目录与检查点、重复安装及失败测试包回退。[行情与 DEX 场景](https://github.com/hxx344/trading-platform/actions/runs/47127242316/job/144327049542) |
| 原生开仓策略与受理 | `c6f9ce1` 保留两组新增生产回归。200 毫秒校准后可恢复累计，旧重放无法计入新窗口。事务首笔写入前，报价在最后有效毫秒受理，任一时钟到期时不写任务、回执或锁。正式 `v0.165.0` 源码的六个同库用例实跑通过。[策略审查](reviews/2026-12-03-architecture-strategy.md) · [受理边界审查](reviews/2026-12-03-architecture-execution-clock-final.md) | 两项独立复核均已结束。Ubuntu 八个仓库测试分片通过，正式旧版同库实证见第 6 节。 |
| 执行政策与通用状态机 | `1f7a441` 的执行器与金油 56 项通过，涵盖停发、失租、接管与金油持仓分类。`c6f9ce1` 的执行器与四腿 115 项核对共享预览入口、确认与恢复。原油、金油以 `v0.164.0` 做双向接管的证据留在原工作包。[执行政策审查](reviews/2026-12-03-architecture-execution-policy.md) | Ubuntu 控制与执行、损坏的降级和部署记录修复场景通过，覆盖组件切换、失败回退与记录修复。[候选 CI](https://github.com/hxx344/trading-platform/actions/runs/47127242316) |

### 现有跨模块引用的处理位置

| 现有引用 | 迁移时的处理 |
| --- | --- |
| ASTER 盘口从账户推送模块借用 `SocketLike` | G 批已将套接字形状移到 [ASTER 目录](../src/aster/socket.ts)，账户推送模块原名转出。私有流的 listen key 及续期仍归 ASTER 账户推送。登录和 MEV 密钥校验各自归鉴权与 MEV 模块。[盘口](../src/aster/depth-stream.ts)（v0.244.0 随拆单删除，见 [archive/aster-unwind.md](archive/aster-unwind.md)） · [私有流](../src/service/stream.ts) |
| 资产、链上套利复用网络与到账证明，资产同步还反向导入 `currentLedger` | G 批已提取 [账本查询](../src/asset/ledger-read.ts)，同步不再加载持锁的存储，`store/sync` 的循环例外已删除。链上业务声明目录与到账证明接口，资产存储实现后由服务注入，原有用例覆盖账户更换与撤权后的旧证明。共用的中止等待移到 [公共文件](../src/until-aborted.ts)，链上套利对资产目录没有运行时引用。币安连接器和监控读取器各自的同名函数在中止时的错误处理不同，有意保留。同步锁、凭据和快照事务仍由资产端管理。[资产存储](../src/asset/store.ts) · [证明装配](../src/service/chain-arb-ledger.ts) |
| 期权与行情服务互引，DEX 同时有协议、宿主和引擎 | 保留已有协议。G 批登记了两条运行边：期权客户端在没有行情服务时动态加载本地公开行情，行情侧只复用 Bybit 分页且不加载签名客户端，其余均为类型引用。D 批已拆录制，第二种独立引擎出现时再抽注册接口。[期权客户端](../src/options/client.ts) · [行情读取](../src/market/options-data.ts) · [DEX 宿主](../src/dex/host.ts) |
| 网页直接导入精度与 K 线代码，静态资源位置相对 `web-assets.ts` 计算 | 各批没有搬移这些公共文件，现有导入保持不变。以后搬移时同步调整实际使用方，或短期保留兼容入口，并用页面构建和包内资源加载验证路径。[前端合约读取](../web/src/native-spread-requests.ts) · [K 线缓存](../web/src/monitor-candle-cache.ts) · [资源路径](../src/web-assets.ts) |
| 工作台导入器与六个模块导入器互相引用 | H 批已将身份切换与凭据解密移到 [导入公共函数](../src/service/import-shared.ts)，模块导入器不再引用调用它们的导入器。该文件只由 root 助手加载，已记入 `helperOnly`。[导入器](../src/service/import-workbench.ts) · [归属清单](../deploy/component-digests.mjs) |
| 契约、交易所接入和执行器反向引用业务目录 | H 批按职责下沉：合约识别归 [交易所接入](../src/live/native-symbols.ts)，原生委托契约归 [契约层](../src/native-contracts.ts)，公开盘口归 [交易所接入](../src/live/public-books.ts)，持仓视图归 [公共读取](../src/dual-leg/native-portfolio.ts)，中间价、按名义取量与调平计算归 [通用执行](../src/legs/pair-balance.ts)。原生规则账本由 [服务入口](../src/service/main.ts) 注入执行器，同事务受理的语义不变。 |

## 6. 发布、回退与最终验收

B3、C2、D2 随 `v0.160.1` 发布。三批在各自审查记录中以 `v0.159.2` 为开发基线，合集的紧邻回退版本为 `v0.160.0`。发行版按独立提交合入，沿用已保存设置、执行账本和录制数据。

D3a、E1、F2 随 `v0.161.1` 发布，紧邻回退版本为 `v0.161.0`。三批沿用现有执行与 DEX 账本、工作台导入请求和配置。F2 使用紧邻正式包验证了执行面和 root 助手任一侧先升级的交接。

D3b、E2、F3 随 `v0.161.2` 发布，紧邻回退版本为 `v0.161.1`。双向验证覆盖 DEX 的并发减仓未决槽、执行器的原编号受理回执和控制面的设置页路由。

E3、E4 随 `v0.161.3` 发布，紧邻回退版本为 `v0.161.2`。在同一 SQLite 账本上双向核对发送前中断、兼容旧格式的在途部分成交、追价回执尚未完成核对时保锁，以及已确认的追价策略按原编号停止和补差。包指纹影响执行器组件。

G 批随 `v0.161.4` 发布，紧邻回退版本为 `v0.161.3`。本批只搬移代码并增加守卫，不改账本、配置和协议，回退无需处理数据。包指纹影响执行器与行情组件。[G 审查](reviews/2026-12-03-architecture-g.md)

H 批随 `v0.162.1` 发布，紧邻回退版本为 `v0.162.0`。本批搬移代码并把原生规则改为注入，不改账本、配置和协议，回退无需处理数据。契约文件的导入路径变化使四个组件的包指纹都变化，升级时四个服务都会重启。[H 审查](reviews/2026-12-03-architecture-h.md)

`v0.166.0` 已正式发布，标签指向 `0524cd4`，正式发布页的五个资产齐全。主线 CI 和发布流水线均已通过。发布提交相对候选 `42f06b6` 仅更新版本号，主线 CI 复用了候选已经通过的七组 systemd 结果。[正式发布](https://github.com/hxx344/trading-platform/releases/tag/v0.166.0) · [版本提交](https://github.com/hxx344/trading-platform/commit/0524cd480278650358c6dc14eff31a24082429b0) · [主线 CI](https://github.com/hxx344/trading-platform/actions/runs/47128437931) · [正式发布流水线](https://github.com/hxx344/trading-platform/actions/runs/47128437709)

中央回退目标为 `v0.165.0`（`9b61871`）。Windows 使用联合候选和该正式标签源码，在同一临时 SQLite 与模拟交易所上实跑六个原生规则回退及复升场景。`v0.164.0`（`5fbd19b`）保留为原工作包的相邻账本实证。Ubuntu 的组件激活与回退证据来自上节的候选与项目测试包。两个相邻正式安装包的直接交接、线上部署和真实账户未纳入本批验收。[原生回退用例](../test/native-spread-strategy.test.ts) · [策略审查](reviews/2026-12-03-architecture-strategy.md)

用发布包的组件指纹脚本对照 `9b61871` 和 `c6f9ce1`，executor 与 market 的源码指纹变化，control 与 dex 一致。两笔校时和受理补丁合计仅改变 executor 指纹。实际激活还依赖单元、配置、运行时及版本交接。[组件指纹脚本](../deploy/component-digests.mjs)

常规回退先在新版停止持续规则，等待已受理任务结清，核对两所活动订单、持仓和未决敞口，再按安装流程带着当前配置、账户绑定和最新账本回退。行情排行检查点留在 market 的独立状态目录，旧版可忽略该文件。[原生跨所操作](native-spread.md) · [行情状态与安装](funding-ranking.md)

旧版接管持续规则时，等待开仓和已持仓都显示人工核对。停止这些规则后释放规则归属，两腿仍有实际持仓且任务锁已释放时可在旧版带入手动平仓。已有受理任务继续按原任务号核对和结清，成功配平后停止规则，异常结果保留人工核对和原任务锁。复升保留旧版已停止状态。在途规则于旧版收到停止请求后立即复升，也只结清原任务。[同库回退结果](reviews/2026-12-03-architecture-strategy.md)

- **按组件说明影响。** 打包时比较四组件的源码指纹，安装时还要核对 Node 运行时、systemd 单元、配置、环境或场所账户文件等实际激活条件。Worker 路径、前端跨目录导入、`localReaders`、`helperOnly` 和 CI 的路径筛选随受影响的入口更新。涉及真实服务激活时复用现有 Linux CI。[安装器](../deploy/install.sh) · [CI 配置](../.github/workflows/ci.yml)
- **相邻版本可交接。** 涉及 IPC 或持久状态的批次覆盖旧客户端调用新服务、新客户端调用仍被固定在旧版本的服务。验证上一稳定版能读取当前配置、权威账本及未决任务。若旧版无法解释新增状态，先交付兼容读写，或在停止新受理并结清在途任务后执行有条件的回退。已经发生的成交按交易所现场核对，回退程序时保留最新账本。[DEX 迁移与回退用例](../deploy/test-dex-handoff.sh) · [配置兼容实例](module-switch.md)
- **用新需求验收。** 同一执行方式增加一个触发策略，应只触及策略、必要的状态或配置、一处装配及其测试。新只读模块能在没有交易写入接口的环境运行。新增录制来源能独立验证采集且无需修改下单状态机。每个样板记录实际改动范围、受影响进程和失败时的恢复结果，供下一业务直接复用。

下表保留已发布的样板，供本轮候选做回归对照。

| 新需求 | 样板与实际改动范围 | 受影响进程与失败恢复 |
| --- | --- | --- |
| 同一执行方式增加触发策略 | C2 的即时生产规则与持续 30 秒的离线样例共用 [策略判断](../src/native-spread/strategy.ts)。新策略增加判断、参数与状态，在规则处装配一次。[策略回放](../test/native-spread-strategy-replay.test.ts) | 随 `executor` 发布。受理与规则登记在同一事务，登记失败时一起回滚。[C2 审查](reviews/2026-12-03-architecture-c2.md) |
| 新只读模块 | Var 标的筛选把视图、目录读取和后台循环装配成一个模块，不接收交易写入接口。[只读模块](../src/service/var-screener.ts) | 运行在 `executor` 内。限流期限跨重启恢复，停用后的迟到应答被丢弃，检查点损坏时重新采集。[C1 审查](reviews/2026-12-03-architecture-c1.md) |
| 新增录制来源 | Arcus 参考源新增一个采集文件，并接入录制器、逐笔库、录制 Worker 和引擎里的录制装配与读取接口，下单状态机未改动。[采集](../src/varlighter/arcus-ticks.ts) · [录制器](../src/varlighter/recorder.ts) | 只影响 `dex`。录制启停、线程退出、重启续录和断档按 D1 的用例验收。[Arcus 审查](reviews/2026-12-03-dex-recording-arcus.md) |

## 7. A 批的依赖与发布基线

本批按 R1 增加测试。运行 `node --test test/architecture.test.ts` 可以单独核对，`pnpm test` 及其 CI 分片会自动收录。检查只解析源码。散列与激活继续使用部署脚本已有的实现。[依赖扫描](../test/architecture-graph.ts) · [边界及例外清单](../test/architecture.test.ts)

### 源码边界

- 文件图涵盖 `src/` 内的 JS/TS 实现，排除声明文件和 CI 生成的 Go 签名器运行库 `wasm_exec.js`。静态值导入、重导出、字面量动态导入和本地 `require` 构成运行边。声明级 `import type`、`export type` 和类型位置的 `import()` 单列。Node 擦除 `import { type T }` 中的名称后仍加载目标模块。非字面量模块加载会报告位置，须先明确目标才能计入检查。
- 对每个文件检查能够返回该文件的运行边，覆盖自环、已有循环里新增的边及跨越多个模块的新循环。A 批起点有 14 条循环内引用，分别来自资产同步与工作台导入。G 批消除资产同步的 2 条，H 批消除工作台导入的 12 条，循环基线现在为空。新增循环须先消除，或按具体调用方和目标登记原因。
- 基础文件及 `core/`、交易所接入及公共契约、通用执行代码及 `legs/` 依次划定依赖方向。`live/canary.ts` 是组装入口。其余业务目录作为上层，因此增加业务目录也会受到保护。A 批登记 18 条反向运行边，B2、B3 消除其中 2 条，H 批消除其余 16 条，基线现在为空；类型引用不触发运行时守卫。分层明细以测试清单为准。

### 独立入口和安装时替换

| 类别 | 实际入口及归属 |
| --- | --- |
| DEX Worker | `engine.ts` 按 URL 打开或转交 `history-worker`、`arb-history-worker`、`scalp-worker` 和 `replay-worker`。`lead-streams.ts` 使用 `lead-worker`，`recorder.ts` 使用 `tick-worker`。`lead-runtime-worker.ts` 和执行 SQLite 检查点的 `checkpoint-worker.ts` 都在新线程加载自身。这 8 个入口计入 DEX 源码摘要，跨线程加载单独检查。CI 生成的 WASM 与 Go 运行库也随 DEX 发布。[入口清单](../test/architecture.test.ts) · [打包脚本](../deploy/package.sh) |
| Python 子脚本 | 资产读取器使用 `scripts/variational-balance.py`，归执行面。Var 传输使用 `scripts/variational-request.py`，执行面包含它，行情与 DEX 组件在传输模块可达时也包含。`import-workbook.py` 是随包分发的手工转换工具。[组件指纹](../deploy/component-digests.mjs) |
| 本地读取器 | `localReaders` 按“调用文件 → 被读取文件”逐条列出安装后由行情 IPC 替换的边，包含监控、永续价格与资金费历史等。删边仅作用于已安装执行面对应的调用点；同一文件经其他运行路径到达时仍计入摘要。[完整引用对](../deploy/component-digests.mjs) |
| 安装、导入和更新 | root 单元实际启动 `service/import-helper.ts` 和 `service/update-helper.ts`，安装器还调用配置助手、探针和 DEX 库交接工具。`helperOnly` 仅排除未知归属文件的兜底纳入；常驻执行面仍使用 `import-channel.ts`，控制面仍使用 `service/update.ts`。控制探针按现有 `src/control/` 规则归控制面。[导入单元](../deploy/trading-platform-import.service) · [更新单元](../deploy/trading-platform-update.service) · [归属清单](../deploy/component-digests.mjs) |

### 四组件的源码摘要与安装激活

打包从四个常驻入口实际加载的模块出发，结合目录兜底、特殊文件与脚本归属，按相对路径、文件字节及 `package.json` 的运行字段计算摘要。包版本号不在这些字段中。安装器先用源码摘要选择组件固定版本，再用运行环境与现场状态决定重启、重载或沿用。[摘要算法](../deploy/component-digests.mjs) · [安装激活](../deploy/install.sh)

| 组件 | 源码入口或特殊归属 | 除源码外的主要激活因素 |
| --- | --- | --- |
| `executor` | `src/service/main.ts`，含兜底归属的源码与两个 Var Python 助手 | Node 身份、执行单元、执行环境摘要。另核对当前运行程序和生效配置。 |
| `control` | `src/control/main.ts`，含控制目录、静态资源加载代码及更新客户端 | Node 身份、单元、监听配置和代理环境。仅当前发布目录变化时可重载页面。 |
| `market` | `src/market/main.ts` 的可达模块，按归属含 Var 请求助手 | Node 身份、单元和行情环境，另核对运行目录与探针。 |
| `dex` | `src/dex/main.ts`，含 DEX 与 Var/Lighter 目录兜底、Worker 和签名器 | Node 身份、单元、DEX 环境及可选场所账户文件摘要，另核对运行目录与探针。 |

单元漂移、组件未运行、被中断的切换与健康检查也会影响最终动作。Linux CI 的 `install (1)` 已验收“只改 DEX 引擎仅 DEX 摘要变化”和“执行面引入 DEX 引擎时打包失败”。涉及部署激活的后续批次另按现有路径筛选执行真实 systemd 验收。[安装用例](../deploy/test-install.sh) · [CI 的平台检查](../.github/workflows/ci.yml)


## 8. 从 v0.166.0 继续完成装配与执行边界

（本节与第 9 节记录的 ASTER 划转、ADL、持仓与 GTX 已在 v0.244.0 随配对下线，见 [pair-removal.md](pair-removal.md)；`src/service/aster-page.ts` 等文件已删除，记录保留原文。）

本批以 `8fd3740` 为开发基线。主线发布正式 `v0.166.1`（`57bc035`）后，重构的 23 个提交完整重放到 `6f70715be59df8aaf4d8eb7e3aa8a308b70388d1`，逐个补丁对照一致。四个进程继续使用现有配置、授权和账本。版本回退按各执行域先停发、排空并核对原委托，再由旧版按原号接管未决记录。[执行器](executor.md)

紧邻回退目标为正式 `v0.166.1`。DEX 独立兼容复核核对了 `v0.166.0` 和 `v0.166.1` 的测速解析、历史和待核对记录读回、SQLite 存储以及 IPC。最终候选沿用原账本和协议。执行域的 Windows 同库回退与复升实测使用正式 `v0.166.0`（`0524cd4`）。[DEX 兼容复核](reviews/2026-12-04-architecture-market.md) · [紧邻回退目标](https://github.com/hxx344/trading-platform/releases/tag/v0.166.1) · [Windows 同库实测版本](https://github.com/hxx344/trading-platform/releases/tag/v0.166.0)

| 边界 | 接入方式与归属 |
| --- | --- |
| 模块与宿主 | 各模块通过业务声明提供路径、循环和停用检查。新增观察模块通常只改本域和启动登记。设置项和只读令牌授权继续按现有合同显式登记。主进程统一管理运行就绪、续租、账本清理、进程间通知、账户流及共享资源关闭，并让已有在途工作按原顺序接管。[模块装配](../src/service/executor-modules.ts) · [运行调度](../src/runtime.ts) · [模块审查](reviews/2026-12-04-architecture-modules.md) |
| 共用交易执行 | 原油、海力士、金油和原生规则由各自的政策产生计划或意图。双腿执行统一办理受理、原号去重、合约锁、订单查撤与补对冲。原生即时和持续规则复用同一受理事务和最终报价时效检查。共同接入原 SQLite 账本。新策略复用既有执行方式时，只需策略判断、状态及明确接线。[执行模块目录](../src/execution-entry-modules.ts) · [两腿执行](../src/legs/executor.ts) · [策略审查](reviews/2026-12-04-architecture-strategy.md) |
| ASTER | 划转、ADL 和持仓在 ASTER 域装配，继续使用同一 executor 的主写者和主账本。恢复在同一事务按既有顺序处理。GTX 仍用独立账本，发包前借用同进程的实时租约检查，停机时允许核对与撤销已有原单。旧 `/api/state` 的 ASTER 字段由窄读取投影提供。[ASTER 域审查](reviews/2026-12-04-architecture-execution.md) · [状态投影](../src/service/aster-page.ts)（v0.244.0 删除） |
| 独立执行与公开数据 | 期权、Ondo 和 MEV 沿用本域的 RFQ、场所委托、会话或链上确认边界。DEX 执行由 dex 自己持有账本和签名。市场进程继续持有公开资金费率排行的来源与检查点，executor 只按监控开关、代次及会话权限转发。root 助手继续经原交接目录接收设置与更新请求。[市场与 DEX 审查](reviews/2026-12-04-architecture-market.md) · [导入交接](module-import.md) |

### 验收证据

Windows 原生的模块工作树在 `3ab568d` 完成类型检查。第一组 40 项通过，覆盖模块清单、实际启动、事件流清理、交易与市场路由；第二组 61 项通过，覆盖 HTTP、控制面、监控与缓存；租约拆单、DEX、只读令牌和实际装配组 65 项通过，3 项 DEX 库复制按 Windows 条件跳过。相邻组各自报告，启动装配用例在其中重叠。生产入口替身在 DEX 原路径确认仅有白名单范围的令牌才可读取，输出标识脱敏且转发为 `noFetch`。同一入口的 ASTER 配置写入要求会话和请求标记，原号重放保持后续写入值，同号异内容返回 409。合约价差 SSE 验证显式可用的 gzip、单星号和 gzip 禁用三种头值。监控和 DEX 路由的夹具复测 25 项通过。[模块审查](reviews/2026-12-04-architecture-modules.md) · [生产装配测试](../test/executor-modules.test.ts)

工作包独审已关闭 `5697693` 的原生持仓 P1，复测使用正式旧版源码和同一临时执行账本。ASTER 主执行域在 `38479e6` 核对主租约、同事务恢复和 GTX，初始化复核项在 `a16605d` 关闭。交易生命周期的最小能力复核已完成，资产与 Ondo 的最后两项 P2 由 `9799141` 关闭。HTTP 最终独审无 P0–P3，核对了生产 SSE 的起停和 gzip、会话鉴权及 DEX 只读转发。DEX 测速的两项 P2 通过本机命名管道和 Edge 替身关闭，掉答时保留原请求号，刷新后只查询该请求。[执行域审查](reviews/2026-12-04-architecture-execution.md) · [交易模块审查](reviews/2026-12-04-architecture-strategy.md) · [市场与 DEX 审查](reviews/2026-12-04-architecture-market.md)

最初候选 `59c3043` 的 Ubuntu 第 1 分片因连续性夹具遗漏 ASTER 路由返回 404。`5164b26` 接回生产路由工厂和状态投影。独审用两个固定源码归档分别复现旧版 404 和修复后完整用例 1/1 通过。控制面退出期间，原执行器和租约持续运行，两腿、划转及 ADL 按原记录结清，控制面重启后按原编号恢复。[初次失败任务](https://github.com/hxx344/trading-platform/actions/runs/47161150767/job/144448674550) · [模块审查](reviews/2026-12-04-architecture-modules.md)

`11853f4` 与重放后的最终候选 `6f70715` 各自通过 Ubuntu 完整安装 `install (all)`、八个测试分片及七组真实 systemd 场景。七组覆盖迁移与导入、行情与 DEX、控制与执行、换端口、新旧拓扑、损坏的降级和部署记录修复。`6f70715` 的 Windows DEX 与控制面回归通过 64 项，3 项 Linux 专用用例按平台条件跳过。[重放前 Ubuntu 验收](https://github.com/hxx344/trading-platform/actions/runs/47163475133) · [最终候选 Ubuntu 验收](https://github.com/hxx344/trading-platform/actions/runs/47164266682)

正式 `v0.166.2` 的发布提交为 `7feecb58988a17191d79c0ece54829e69c5d3fb1`，相对 `6f70715` 只改了 `package.json` 的版本号。主线 CI 通过八个测试分片及八个安装分片，`platform-plan` 核对版本号差异后复用最终候选的七组 Ubuntu 验收。[主线 CI](https://github.com/hxx344/trading-platform/actions/runs/47165180099) · [systemd 验收复用记录](https://github.com/hxx344/trading-platform/actions/runs/47165180099/job/144463180888)

发布流程的 `build`、`ci`、`publish` 全部通过。正式发布页有 22 项发布说明与 5 个资产，`SHA256SUMS` 所列四个发布文件的 SHA-256 与 GitHub 资产摘要一致。[发布流程](https://github.com/hxx344/trading-platform/actions/runs/47165179988) · [正式 v0.166.2](https://github.com/hxx344/trading-platform/releases/tag/v0.166.2)

用正式 `v0.166.0` 标签归档核对模块工作包 `3ab568d`，executor 和 control 指纹变化，market 与 dex 指纹一致。Windows 扩展回归与正式标签都复现了文件模式、目录同步、资产备份和大请求断连等平台限制。Windows 验收使用临时账本和 HTTP、IPC、场所替身。安装与 systemd 证据来自 CI 的隔离 Ubuntu 运行器。[组件指纹脚本](../deploy/component-digests.mjs) · [平台 CI](../.github/workflows/ci.yml)

## 9. 补齐四服务架构的逐项验收

本轮按架构图从部署归属、公开采集、宿主能力、交易原号和行情连续性五项验收。本节阶段检查使用正式 `v0.166.2`（`7feecb58988a17191d79c0ece54829e69c5d3fb1`）作回退对照。Windows 检查采用临时账本、本机 HTTP/IPC、公开行情与场所替身。新旧混跑还使用该正式版归档，校验 SHA-256 `85dfd6855d19de82a5918c98f5c29e9b091035a67340521bfb07dad4b72c8f01`。[v0.166.2 发行记录](https://github.com/hxx344/trading-platform/releases/tag/v0.166.2)

| 架构图要求 | 对照验收与依据 |
| --- | --- |
| 四服务、原业务规则与权威账本 | 启动单元和进程边界核对 `control`、`executor`、`market` 与 `dex`。ASTER 划转与 ADL 继续共用主 SQLite 与主租约，GTX 独立账本借用该租约，MEV 仍由 executor 管理。DEX 自有状态和签名。原油、海力士规则与已有归属按定向业务测试核对。[执行装配](../test/executor-modules.test.ts) · [GTX](../test/aster-unwind.test.ts)（v0.244.0 删除） · [海力士调平](../test/hynix-rebalance.test.ts) · [DEX 服务](../deploy/trading-platform-dex.service) |
| Var、EQN 和资金费率归 market | Var、EQN 的采集和限流状态由 market 的公开能力运行，执行面按启用和代次提供受控入口。旧 market 在同一连接代次明确不支持时，执行面启用兼容采集。双向 IPC、原生目录、429 期限、两步独立回退、资金费率排行有固定用例。[公开采集](../test/market-observers.test.ts) · [限流交接](../test/var-cooldown-handoff.test.ts) · [资金费率排行](../test/market-funding-ranking.test.ts) · [权限单元](../deploy/trading-platform-market.service) |
| 宿主按 `owner` 和 `requires` 装配 | 正常工厂和实际启动入口检查宿主归属、最少能力、路由重复和缺失。观察绑定失败能关主库、清退资源以及同目录重启，DEX 在打开账本前拒绝错误令牌投影。原模块停用与清退继续走原入口。[宿主能力](../test/module-host-capabilities.test.ts) · [执行装配](../test/executor-modules.test.ts) |
| 各域原号受理与只读查询 | 主执行、ASTER 与 GTX、期权、Ondo、MEV 及 DEX 用各自权威域保存受理。用不同会话、重复编号、重启、响应丢失和旧发行版核对原引用及派发数。[主域](../test/trade-request-main.test.ts) · [HTTP](../test/http.test.ts) · [期权](../test/options.test.ts) · [Ondo](../test/ondo-service.test.ts) · [MEV](../test/mev-setup.test.ts) · [DEX](../test/dex-trade-commands.test.ts) |
| 行情中断时查撤、补对冲和报价保护 | 断链时按原订单查撤，已确认成交按实际量补对冲。首腿和调平遵守有效盘口与原截止，旧代次、过期与超前均无新增风险委托。[行情连续性](../test/market-continuity.test.ts) · [海力士调平](../test/hynix-rebalance.test.ts) |

### 固定点证据

- **公开采集与回退。** `ab7bf010cd0038545f3a711b2c25e06ef06ce1e5` 的公开采集、资金费率、Var 和 EQN 测试 56 项通过。旧 executor 配新 market 时旧进程继续采集，新 market 等待启用声明。新 executor 配旧 market 时，同一连接明确不支持才启动旧采集，换代后先清退兼容采集，再由新 market 接管。原生目录恢复，旧订阅归零。`f9814403a4a1da7cafb469dc0f4cd7d869d5d8ee` 收到替身 429 后在原子写入与 IPC 投影之间停止。安装交接将原期限交给正式版，期限前请求为 0，期限后恢复一次公开请求。`45201d25ecbcbcd6c1ece201ddad825b03488dd5` 的原生 Git Bash 安装夹具再验证先回 market、后回 executor，和旧 IPC 较短期限的保护。四个服务单元的原归属、原有 OKX 窄投影及 market 状态与执行账本的路径隔离按固定源码核对。
- **正常宿主与路由。** `45201d25ecbcbcd6c1ece201ddad825b03488dd5` 的拓扑、装配和路由 55 项通过。正常生产入口拒绝错误宿主、重复或缺失绑定。DEX 令牌投影在打开账本前校验。`control → executor → DEX` 的回执由原会话读回。`8cb617b606bc6e13356f20c7554d67a91b3d6bb5` 又验证一个清理回调报错后继续清退，其余资源释放且同目录能重启。
- **主域原号与会话。** `45201d25ecbcbcd6c1ece201ddad825b03488dd5` 实测旧→新→旧和新→旧→新各重开同一主 SQLite。原号 `24bada5c-5a8a-4e2d-8112-6cb69e50817d` 与 `f0678094-84b1-4aa2-a216-bd9115173ce4` 各保留 1 个任务，两个场所各 1 次委托。原会话查回原任务，其他会话查不到，未登录返回 401。真实正式版 MEV 路由收到版本化部署请求 `06a23bd4-49bf-4616-92b5-f72f2c602083` 在分派前返回 404，替身链写入为 0。旧客户端的普通旧入口仍能提交 1 次。
- **各业务域恢复。** `8cb617b606bc6e13356f20c7554d67a91b3d6bb5` 核对生产装配的资源清退，MEV 部署掉答后的交易哈希，期权、RFQ 和 Ondo 的最初业务引用，GTX 持租清退与重新启动。独立域测试中，两项旧测试夹具因沿用旧查询挂载返回 503，临时改用生产装配后均读回原回执。另两项实账户锁和文件链接失败在 Windows 的正式回退版上同样出现。
- **DEX 操作号。** `d5cfd37dfb521b8832331e5d146c22144c577898` 的原号 `dex-v1-settings-write-f26e03d1-8ec7-438c-9fe7-05f854066f9a` 写入后丢失响应，独立 DEX 重启后原号查回修订 1。业务受理和原号查询各 1 次。同一正式回退发行包的旧测速入口拒绝新格式并发出 0 笔探针，裸 UUID `21d78d70-9662-4c25-8b64-bb75d7c10a78` 保持兼容，重复受理只发 1 笔替身探针。
- **行情连续性。** `45201d25ecbcbcd6c1ece201ddad825b03488dd5` 复用原行情连续性与海力士调平测试，27 项通过。另用该点的 executor 配正式旧版的市场进程替身，断线时按原单 `pa1-d2b275efa7f24790a1580567-0` 查询 2 次、撤 1 次、无新增委托。海力士原请求 `4e7ae236-024a-423e-8048-cfedeee1be0c` 在行情断开时等待，新行情代次有效后同一任务提交 1 次，主租约代次保持 1。已有用例同时覆盖确认成交的补对冲与过期、超前、旧代次盘口的发单保护。[行情连续性](../test/market-continuity.test.ts) · [海力士调平](../test/hynix-rebalance.test.ts)

### 最终联合候选与紧邻正式版对照

验收源码为 `dd04a526c8aee211e41785b4ea3391ff385babcd`，紧邻回退版为正式 `v0.167.1`（`5649099db8626adbe2fc7da8f83629afc216afc8`）。统筹在 Windows 原生环境通过 `pnpm check`、页面构建及 13 个文件的定向回归。共 246 项，223 项通过，23 项因工作台账户写者的既有条件跳过，零失败。临时账本和本机 HTTP/IPC 均使用公开数据与场所替身。[v0.167.1 发行记录](https://github.com/hxx344/trading-platform/releases/tag/v0.167.1)

- **服务与行情。** 在最终候选上启动独立的 control、executor、market 和 DEX。登录经 control 转发到 executor，Var、EQN 与 DEX 页面均可读取。单独停 market 时 Var 返回 503，DEX 保持 200。新 market 实例接管后 Var 恢复 200。此前 `e509990cf55162bc6140818097eee5bf399d229e` 单跑控制面重启，control PID 变更，executor PID 与主租约代次保持，控制面停机期间完成两腿任务、划转及 ADL。正式候选定向回归覆盖行情断线、Var 429 交接与宿主声明。Var 搜索和 EQN 信息展开的实机页面证据见 `810e0893d6d6b9a0791aeaae5a24ae5225cd3985`，两者在 1280 与 390 像素下均可操作。[行情连续性](../test/market-continuity.test.ts) · [公开采集](../test/market-observers.test.ts) · [宿主和回执](../test/executor-modules.test.ts)
- **主执行与 ASTER。** `ed806d460f5aa2842e7d6cc0a0646c70300c9652` 的独立复核对两份正式回退源码各跑 6 项，覆盖旧版首次安装原生模块时拒绝 `exec-v1` 新号、合法旧 UUID、同号跨域隔离和停发。`e509990cf55162bc6140818097eee5bf399d229e` 验证 ASTER 换绑不沿用旧授权。包含 v0.167.1 的 13 项及 v0.166.2 的 3 项均通过。Edge 在 1280 与 390 像素下遇到两笔旧编号查询异常时，刷新未发新 POST，两个新配对版本分别成功操作。原配对接受的交易继续按原会话查询。[主域接管](../test/trade-request-main.test.ts) · [HTTP 回退](../test/http.test.ts) · [主域独立复核](reviews/2026-12-04-architecture-trade-requests.md)
- **DEX 相邻同库。** 最终候选按正式旧版→候选→正式旧版→候选四次打开同一临时库。请求 `dex-v1-settings-write-9ef657f9-b3ed-4c78-a2cb-98d95f80cc04.jaY6LRWYoHwHi_s2tgcP1HizbiZqP9EONBEoD2dwjEI` 持久受理后丢失 IPC 应答，HTTP 返回 502。旧版仍读到设置修订 1 及四项剥头皮延时字段。回升后一次原号 GET 查回修订 1，业务受理 1 次。另用正式旧测速 HTTP 验证带参数指纹的新号在分派前返回 400，裸 UUID 仍只受理一次。最终候选 DEX 限额页面在 1280 与 390 像素下保留完整原号，刷新和核对后总计仅 1 次 POST。[DEX 编号与回执](../test/dex-trade-commands.test.ts) · [旧测速](../test/dex-order-bench.test.ts) · [剥头皮只读状态](../test/mcp-readonly.test.ts)
- **MEV 页面。** MEV 最终候选页面连接真实 `v0.167.1` HTTP 宿主，部署请求 `e3f9bfe8-da25-4947-aeb8-f471d0fc7cd7` 只发 1 次版本化 POST，旧版分派前返回 404。刷新后查询保持原号，链替身写入 0。普通旧客户端经旧路径仍可提交。[页面回执](../web/test/domain-trade-requests.test.mjs)
- **组件发布。** `810e0893d6d6b9a0791aeaae5a24ae5225cd3985` 的发行源码曾因运行时引用开发依赖 `ethers` 导致组件指纹程序退出 1。`8e251872caa40825f23022f9dddbe01813da2221` 的无依赖归档和最终候选均生成四个组件指纹。Ubuntu 安装检查和七组真实 systemd 场景是正式发布门禁，证据由固定候选的 GitHub Actions `platform-plan`、`platform-systemd` 和安装检查任务保留。[组件指纹](../deploy/component-digests.mjs) · [候选 CI](../.github/workflows/ci.yml) · [Ubuntu 场景表](../scripts/ci-systemd.mjs)

## 10. Wave 4 模块化装配、开关扩围与前端目录重组

本节记录 Wave 4 切片 `w4-modular-assembly` 基于主线基线 `v0.312.0`（`2686ae21`）实施的架构瘦身、模块开关扩围与前端目录重构。

### 10.1 R3 四项声明

- **风险等级**：R3（涉及 `src/service/main.ts` 装配与停服顺序、模块开关配置校验与 fail-closed 忙碌拦截、前端全量目录重组）。
- **行为（Behavior）**：
  1. **`src/service/main.ts` 声明式模块化装配与确定性生命周期**：将原 1,705 行单文件入口拆分为 542 行顶层编排（含 CLI 入口以兼容生产 `install.sh`） + 6 个职责单一的装配模块；引入 `createServiceLifecycle()` 实现启动阶段统一登记清理钩子、启动中途失败时的严格 LIFO 回滚（不掩盖原始启动错误，且零句柄/锁/库泄漏）、以及正常停服时的 `drain -> flush -> close` 确定性 LIFO 逆序关闭。对外 HTTP 路由、`/api/status`、`/api/host`、split-topology（`control`/`executor`/`market`/`dex`）、只读令牌、L205 仲裁与全部现有测试断言保持 100% 一致。
  2. **设置页模块开关扩围（+7 项）**：将无需独立 systemd 单元且边界清晰的 7 个默认开启模块（`optionsIv`、`fundingArb`、`tokenRegime`、`capYt`、`dailyReport`、`replay`、`analytics`）安全纳入现有 `disabledModules` 体系，不新增顶层 `config.json` 键；为所有含告警规则、后台调度或在途请求的模块补齐 fail-closed 忙碌拦截（409 `module_busy`），未显式禁用时保持 100% 默认向后兼容（详见 [module-switch.md](module-switch.md)）。
  3. **`web/src/` 扁平根目录按领域重构**：将原扁平散落在 `web/src/` 根目录的 269 个组件/模型/样式文件按领域归类进 22 个目标子目录，根目录文件数由 **319 降至 50**（保留 25 个不可触碰的 Apyx 域文件、14 个被 Apyx 及 Apyx 测试直接引用的共享基础文件、11 个根壳层/入口/样式文件）。同步重写全仓相对引用并通过 TypeScript 检查、生产构建与全量无头 Chromium 验证。
  4. **消除 9 处遗留 `as unknown as`**：清零 `src/service/main.ts`（3→0）及 4 个非 Apyx `web/src/` 基线文件（6→0），在 `scripts/lint-ts.mjs` 精确收紧对应 5 条基线（114 → 105），未触碰其他切片条目。
- **影响面（Impact Surface）**：
  - 后端装配与开关：`src/service/{main,lifecycle,native-accounts-assembly,alerts-assembly,domain-assembly,module-registry,runtime-assembly,config,module-config,module-switch,executor-modules}.ts` 与 `src/shell-view.ts`（补充 3 个可选只读模块布尔位 `dailyReport`/`analytics`/`replay`）。
  - 前端目录与开关：`web/src/` 非 Apyx 文件目录重组、`web/src/settings/{ModuleSwitches.tsx,module-switch-form.ts}`、`web/src/App.tsx`、`web/src/eth-browser-wallet.ts`、`web/src/operations/{rollback-preview-form.ts,update-view.ts}`、`web/src/dual-leg/trading-shared.tsx`。
  - 静态门禁与测试：`scripts/lint-ts.mjs`（仅删 5 行基线）、新增 `test/lifecycle.test.ts`、扩展 `test/module-switch.test.ts` / `test/service.test.ts`、同步更新 `web/test/` / `web/browser/` / `test/` 中指向已移动 `web/src/` 文件的导入路径。
  - **严格零冲突边界（零改动）**：`src/apyx/**`、`web/src/Apyx*`、`web/src/apyx-*`、`web/src/apyx-loop/**`、`test/apyx-*.test.ts`、`src/core/**`、`tools/**`、`src/store.ts`、`package.json`、`src/service/dependency-history.ts`，以及除 `src/service/` 外的所有策略/采集模块目录均未修改。
- **失败与回滚（Failure & Rollback）**：
  - 回滚基线：`v0.312.0`（`2686ae21`），命令 `sudo bash install.sh --version v0.312.0`。
  - **回退前必做**：本改造不改 SQLite 表结构，也不新增顶层 `config.json` 配置键；但如果用户在设置页关闭了本次新增的 7 个模块之一（`optionsIv`、`fundingArb`、`tokenRegime`、`capYt`、`dailyReport`、`replay`、`analytics`），**回退前先在设置页把关闭的模块全部开启**（或手工从 `config.json` 的 `disabledModules` 数组中删掉新增键），否则 `v0.312.0` 的 `--check-config` 会因无法识别新成员而拒绝回退。
  - 若所有新增模块均保持默认开启，可直接平滑回滚至 `v0.312.0`，无需迁移数据或改写密钥文件。
- **变更文件清单（File List）**：
  - 新增后端模块：`src/service/lifecycle.ts`、`src/service/native-accounts-assembly.ts`、`src/service/alerts-assembly.ts`、`src/service/domain-assembly.ts`、`src/service/module-registry.ts`、`src/service/runtime-assembly.ts`。
  - 修改后端模块：`src/service/main.ts`、`src/service/config.ts`、`src/service/module-config.ts`、`src/service/module-switch.ts`、`src/service/executor-modules.ts`、`src/shell-view.ts`。
  - 修改/重组前端文件：`web/src/` 269 个文件按领域迁入 22 个子目录；`web/src/App.tsx`、`web/src/settings/ModuleSwitches.tsx`、`web/src/settings/module-switch-form.ts`、`web/src/eth-browser-wallet.ts`、`web/src/operations/rollback-preview-form.ts`、`web/src/operations/update-view.ts`、`web/src/dual-leg/trading-shared.tsx`。
  - 静态门禁、测试与文档：`scripts/lint-ts.mjs`、`test/lifecycle.test.ts`、`test/module-switch.test.ts`、`test/service.test.ts`、`test/web.test.ts`、受目录迁移影响的 `test/` / `web/test/` / `web/browser/` / `scripts/` 导入同步、`docs/module-switch.md`、`docs/architecture-refactor.md`。

### 10.2 `src/service/main.ts` 装配拆解与生命周期

| 文件 | 行数 | 职责 |
| --- | --- | --- |
| `src/service/main.ts` | 542（原 1,705，减少 68.2%） | 顶层编排：`wireService`（唯一 `createExecutor` 入口）、`startService` 顺序装配与失败回滚、及保留于入口的 CLI 契约（`--hash-password` / `--check-config`） |
| `src/service/lifecycle.ts` | 197 | `createServiceLifecycle()` 声明式生命周期管理器（`drain -> flush -> close` 确定性 LIFO、`parallelGroup` 即时登记、幂等与全量错误聚合） |
| `src/service/native-accounts-assembly.ts` | 569 | Variational / Hyperliquid / OKX / Aster / Bitget / Gate / Lighter / Lighter RH / HL-XYZ 场所凭据与连接器装配 |
| `src/service/alerts-assembly.ts` | 328 | 飞书告警设置、Notifier、Monitor Outbox、定时汇总与停服通知编排 |
| `src/service/domain-assembly.ts` | 587 | 各业务域运行时按开关顺序初始化并向 `lifecycle` 即时注册停服钩子 |
| `src/service/module-registry.ts` | 441 | 声明式 `buildServiceModuleManifest`、14 项模块 fail-closed 忙碌探测、在途请求计数与禁用 404 桩 |
| `src/service/runtime-assembly.ts` | 236 | `StartOptions` 类型、`/api/status` 组装、后台轮询任务组与重启信号只读探测 |

> 注：为满足 `test/architecture.test.ts` 与 `test/executor-modules.test.ts` 的直接导入钩子约束，`src/service/main.ts` 保留对 `../executor.ts`（`createExecutor` 仅调用一次）、`./summary.ts`、`./feishu.ts`、`./executor-capabilities.ts`、`./executor-modules.ts`、`./observer-modules.ts`、`./options.ts` 与 `../asset/module.ts` 的直接导入并向下注入。

```mermaid
flowchart TD
  Start["startService (目录校验 / logs.sqlite / marketClient)"] --> Oil["1. prepareOil + register oil.locks.release"]
  Oil --> L205["2. wireL205Arbiter + register l205.close"]
  L205 --> Opt["3. createOptionsSupervisor + register options.stop"]
  Opt --> Store["4. openStore + register store.close (runtimeOwned)"]
  Store --> Obs["5. prepareObserverModules + assembleNativeVenues"]
  Obs --> Wire["6. wireService (createExecutor + lease) + register executor.close (runtimeOwned)"]
  Wire --> Alerts["7. createAlertInfra (register flush & close hooks)"]
  Alerts --> Domains["8. assembleDomainRuntimes (按开关启停并依次 register close/drain)"]
  Domains --> Manifest["9. buildServiceModuleManifest + assembleExecutorModules"]
  Manifest --> Run["10. runExecutor (HTTP + background loops)"]

  Oil -. "中途抛错" .-> Rollback["lifecycle.closeAll (mode: rollback)"]
  L205 -. "中途抛错" .-> Rollback
  Opt -. "中途抛错" .-> Rollback
  Store -. "中途抛错" .-> Rollback
  Wire -. "中途抛错" .-> Rollback
  Alerts -. "中途抛错" .-> Rollback
  Domains -. "中途抛错" .-> Rollback
  Manifest -. "中途抛错" .-> Rollback
  Rollback --> RbOrder["严格 LIFO 逆序清理全部已登记资源 (含 runtimeOwned) -> closeLogs -> 透传原错误"]

  Run --> Stopping["onStopping: 停服通知 + abort watch/updates + boundModules.beginStop"]
  Stopping --> Drain["runExecutor 停 HTTP/后台任务并关闭 executor"]
  Drain --> Stopped["onStopped: 末次告警巡检 -> lifecycle.closeAll (mode: shutdown)"]
  Stopped --> Ph1["Phase 1 (drain): 并行限时排空监控与在途组件"]
  Ph1 --> Ph2["Phase 2 (flush): 顺序冲刷飞书告警队列与监控 Outbox"]
  Ph2 --> Ph3["Phase 3 (close): 严格 LIFO 逆序关闭域库 / L205 / 锁 (跳过 runtimeOwned)"]
  Ph3 --> Final["closeLogs -> runExecutor 关闭 store"]
```

### 10.3 `web/src/` 目录重构映射表

- **重构前（`v0.312.0`）**：`web/src/` 根目录共 **319** 个文件 + 8 个已有子目录（`cex-wick`、`exdiv-arb`、`fundingbook`、`mev`、`monitor-perpetual`、`options`、`token-regime`、`varlighter`）。
- **重构后**：`web/src/` 根目录精简至 **50** 个文件 + **25** 个领域子目录（共迁入 **269** 个文件，总文件数 388 不变）。

| 子目录 | 迁入数 | 目录总文件数 | 领域范围 |
| --- | --- | --- | --- |
| `web/src/analytics/` | 3 | 3 | 绩效归因页面、模型与样式 |
| `web/src/asset/` | 14 | 14 | 资产账本、连接、持仓、修仙境界与报表 |
| `web/src/cap-yt/` | 7 | 7 | Cap Pendle `YT-stcUSD` 监控页、表单与样式 |
| `web/src/cex-wick/` | 4 | 9 | CEX 接针主页面、模型、样式与已有页签 |
| `web/src/chain-arb/` | 5 | 5 | 链上折价套利页面、视图模型与样式 |
| `web/src/crossex/` | 7 | 7 | CrossEx 跨所全仓 KORU 页面、表单与样式 |
| `web/src/daily-report/` | 4 | 4 | AI 每日汇报页面、表单与样式 |
| `web/src/dual-leg/` | 19 | 19 | 原油 / 海力士 / 金油双腿交易页、规则表单与共享组件 |
| `web/src/exdiv-arb/` | 3 | 10 | 除息套利主页面、表单、样式与已有页签 |
| `web/src/funding-arb/` | 11 | 11 | 跨所资金费套利监控页面、面板、模型与样式 |
| `web/src/fundingbook/` | 0（已有） | 4 | 资金费组合（保持原结构） |
| `web/src/mev/` | 0（已有） | 6 | MEV 套利（保持原结构） |
| `web/src/monitor/` | 30 | 30 | 行情监控、原油/海力士/金油详情图、告警与历史模型 |
| `web/src/monitor-perpetual/` | 53 | 62 | 合约价差扫描、图表、模拟盘、执行、退场与告警 |
| `web/src/native-spread/` | 13 | 13 | 合约价差原生跨所套利页面、账户绑定与规则表单 |
| `web/src/news/` | 4 | 4 | EQN 快讯与异动行情页签 |
| `web/src/operations/` | 25 | 25 | 日志、系统状态、主机状态、CrowdSec、在线更新与回滚预检 |
| `web/src/options/` | 16 | 23 | 期权交易、AI 建议、IV 监控、RFQ 与绩效 |
| `web/src/overview/` | 5 | 5 | 总览首页、急停弹窗、模型与样式 |
| `web/src/research/` | 5 | 5 | 历史回放（Replay）与 XYZ 实验台 |
| `web/src/settings/` | 15 | 15 | 设置页、模块开关、工作台导入、只读令牌、安全审计与飞书告警 |
| `web/src/shared/` | 18 | 18 | 跨页通用工具（表单、数字格式、时间、分页、历史合并、Step-Up、图表工具） |
| `web/src/token-regime/` | 4 | 12 | 币种阶段与见顶见底研判主页面、告警面板与已有子面板 |
| `web/src/var-screener/` | 4 | 4 | Var 标的筛选页面、历史面板与模型 |
| `web/src/varlighter/` | 0（已有） | 23 | DEX 价差（保持原结构） |

根目录保留的 50 个文件分为三组：
- **Apyx 域零冲突保留（25 个）**：`Apyx*.tsx`、`apyx-*.ts`、`apyx-*.tsx`、`apyx.css`（未移动、未编辑）。
- **被 Apyx 或 Apyx 测试直接引用的基础模块（14 个）**：`api.ts`、`AppDialog.tsx`、`DomainTradeRecovery.tsx`、`domain-trade-requests.ts`、`eth-browser-wallet.ts`、`labels.ts`、`LazyBoundary.tsx`、`live-resource.ts`、`page-transport.ts`、`route-parse.ts`、`StateViews.tsx`、`svg-plot.tsx`、`svg-plot-geometry.ts`、`use-live-resource.ts`。
- **根壳层、入口与全局样式（11 个）**：`main.tsx`、`App.tsx`、`TerminalShell.tsx`、`route.ts`、`workspace-nav.ts`、`native-pair-route.ts`、`styles.css`、`tokens.css`、`shell.css`、`topbar-status.css`、`aster.css`。

前端构建与硬约束验证结果：
- `web/dist/assets` 文件数：**193**（上限 256）
- `index-*.css`：**44.60 kB / gzip 8.70 kB**（相对 `v0.312.0` 零增长）
- 首屏核心资源 gzip（`index.js` 34.00 + `vendor-react.js` 59.59 + `vendor-icons.js` 7.93 + `index.css` 8.70）：**110.22 kB**（上限 170 kB；叠加 `OverviewPage` 共 116.86 kB）

### 10.4 遗留 `as unknown as` 消除记录

本次共消除 **9 处**（5 个文件全部清零），`scripts/lint-ts.mjs` 的 `AS_UNKNOWN_AS_BASELINE` 精确收紧 **114 → 105**（仅移除下表 5 条，未改动任何其他切片条目）：

| 文件 | 原基线 | 现值 | 改造方式 |
| --- | --- | --- | --- |
| `src/service/main.ts` | 3 | 0 | 在 `alerts-assembly.ts`、`native-accounts-assembly.ts` 与 `module-switch.ts` 中使用具名强类型（`ModuleStateSource`、类型化 SQL 行与存储凭据） |
| `web/src/eth-browser-wallet.ts` | 2 | 0 | 用 `Reflect.get(globalThis, 'ethereum')` + 运行时对象与方法守卫替代双重强转 |
| `web/src/operations/rollback-preview-form.ts` | 2 | 0 | 按字段显式构造强类型 `RollbackPreviewResponse` 返回对象 |
| `web/src/dual-leg/trading-shared.tsx` | 1 | 0 | 用 `const patch: Partial<F> = {}; patch[key] = value;` 替代键索引强转 |
| `web/src/operations/update-view.ts` | 1 | 0 | 在 `parseUpdateView` 中执行结构校验并显式构造 `UpdateView`（保持与全部现有单测和浏览器最小 mock 兼容） |
