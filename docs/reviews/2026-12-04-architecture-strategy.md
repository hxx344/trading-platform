# 交易 HTTP 业务模块审查

2026-12-04，固定基线 `8fd37403637d35070b358234732bce5b7bf666d6`。随同一执行账本可退回已发布的 `v0.166.0`。本批按 R3 审查，涉及下单确认、停止、撤销、减仓、划转、原生会话和请求归属。

## 改动前对齐

原有交易入口通过各自的静态 HTTP 模块交给执行服务装配。浏览器沿用原地址、方法、默认启用条件、状态码、JSON 和请求编号。授权后的宿主读取请求体并提供会话与断开信号。业务模块调用既有策略或执行域，并沿用已有落账和接管流程。

首批提取原油、海力士、金油、原生跨所、期权、CrossEx、Ondo 和 ASTER。共用预览、确认、任务和 `/api/observe` 由公共执行 HTTP 适配装配。`/api/state` 继续汇总划转、ADL 和持仓。`/api/monitor/` 下的行情控制、告警、资金费和 CrossEx 展示设置由行情业务处理。DEX 的交易页经 IPC 到 DEX 执行域。MEV 与资金费组合的路由归属与统筹对齐。

| 业务 | 原有入口与边界 |
| --- | --- |
| 原油、海力士、金油 | `GET /api/{oil,hynix,goldoil}/{market,state}`、`GET /api/oil/pnl`、`GET/POST /api/oil/rules`、`POST /api/oil/rules/{uuid}/{update,start,stop,delete,live,enable,disable,observe,reset}`、`POST /api/hynix/balance/settings`。规则前缀在缺配置时保留原模块提示。 |
| 原生跨所 | `/api/native-spread/` 下的 `var-session`、会话刷新和移除、`symbols`、`details`、`request-status`、`state`、`refresh`、`preview`、`start`、`stop`。详情拒绝重复查询参数，20 秒超时和连接关闭均中止读取。 |
| 期权 | `/api/options/` 下的 `market`、`preview`、`state`、`performance`、`plans`、`tasks`、任务停止、`auto-open`、`rfq`、RFQ 执行和撤销。任务停止只接受原 16 位小写十六进制编号。 |
| CrossEx | `/api/crossex/` 下的状态、引导页、设置、刷新、标的、行情、预览、开仓容量、确认、撤单、原编号核对。设置保留 PUT 和 POST，核对原始路径后才解码编号，业务拒绝与内部错误沿用不同响应。 |
| Ondo | `/api/ondo/` 下的状态、PUT 配置、启动、停止、清理、放弃恢复、奖励视图与参数、奖励盘口。原请求体读取与错误翻译保留。 |
| ASTER | `/api/aster/unwind` 及其状态、预览、启动、暂停、恢复、撤销。`/api/transfer-pairs/` 下的划转设置、开关、余额及历史。`/api/adl/` 下的事件、设置和重启。保留原编号格式、用户会话和分页上限。 |
| 共用任务 | `/api/{preview,confirm}`、`/api/four-leg/{preview,confirm}`、`/api/jobs/{id}` 及 `stop`、`acknowledge`、`adopt-strategy`、`confirm-not-created`、`release-strategy`。大小写及编号先由原路由匹配，拒绝和去重仍归执行器。 |

会话、跨站写请求保护、只读令牌允许的路径、脱敏和控制面转发由现有宿主处理。提取会改变处理器的装配位置，发送、撤单、资金和任务状态由原权威写者管理。注册遗漏会表现为路径不可用，错配可能调用错误处理器或丢失会话和取消。若候选未通过验收，可从候选撤回模块装配。正式回退选择 `v0.166.0` 并保留配置、密钥、SQLite 和各域状态文件。回退时按现有服务停止流程阻断新信号并核对在途委托和保留锁，旧版沿原请求编号继续读取各账本。

验证选择 Windows 原生类型检查、现有 HTTP 替身与针对性交易回归。覆盖未配置与非法路径、方法、JSON 身份、会话与只读权限、确认重放、撤销、原编号查询、原生读中止和跨域结果。此阶段使用本机替身验收，生产装配与独立复核记在下文。

## 装配交接

各工厂返回公共合同 `ModuleHttp`。即使上游视图未配置，宿主也登记这些路由，让业务回送原来的专用 404。工厂无自有循环、开户、存储或关闭动作。套接字、会话、JSON、权限和响应留在宿主。交易域生命周期仍通过原 supervisor、执行器或已有模块描述符装配。

| 静态入口 | 注入能力 | 声明的路由 |
| --- | --- | --- |
| [原油](../../src/oil/module-http.ts) `oilHttp(oil)` | `views.oil`，可缺省 | 6 条精确/编号，`/api/oil/` 处理规则分支兼容回退 |
| [海力士](../../src/hynix/module-http.ts) `hynixHttp(hynix)` | `views.hynix`，可缺省 | 3 条精确 |
| [金油](../../src/goldoil/module-http.ts) `goldoilHttp(goldoil)` | `views.goldoil`，可缺省 | 2 条精确 |
| [原生跨所](../../src/native-spread/module-http.ts) `nativeSpreadHttp(execution, views)` | `Executor` 的原生 HTTP 方法，`views.nativeSpread` 可缺省 | 12 条精确，`details` 带 20 秒读取期限 |
| [期权](../../src/options/module-http.ts) `optionsHttp(options)` | `views.options` 或 `OptionsSupervisor.views`，可缺省 | 12 条精确/编号，`/api/options/` 回退 |
| [CrossEx](../../src/crossex/module-http.ts) `crossexHttp(crossex)` | `views.crossex` 或 `CrossexSupervisor.views`，可缺省 | 12 条精确/编号，`/api/crossex/` 回退 |
| [Ondo](../../src/ondo/module-http.ts) `ondoHttp(ondo)` | `views.ondo` 或 `OndoModule.views`，可缺省 | 9 条精确，`/api/ondo/` 回退 |
| [ASTER](../../src/aster/module-http.ts) `asterLedgerHttp(execution, balanceHistory)` | `Executor` 的划转和 ADL 方法，`views.balanceHistory` 可缺省 | 7 条编号，实际旧路径为 `/api/transfer-pairs/` 和 `/api/adl/` |
| [ASTER](../../src/aster/module-http.ts) `asterUnwindHttp(unwind)` | `views.asterUnwind`，可缺省 | 4 条精确/编号，`/api/aster/` 仅为拆单分支兼容回退 |

## 交易写入归属核对

| 业务 | 现有受理、回执和核对 |
| --- | --- |
| 原油、海力士、金油 | 原油与海力士规则先在自己的规则库保存待确认的原预览号、请求号和账户绑定，再进入共用执行器确认。未知结果按原号重放或只读 `confirmedJob`，按任务结果结算。手动和金油的委托由共用执行任务持有，走主账本的确认、锁和结果视图。[原油规则](../../src/oil/rules.ts#L469) · [执行受理](../../src/legs/acceptance.ts) |
| 原生跨所 | 自动规则通过窄接口受理，在同一 SQLite 事务登记规则在途与任务。`request-status` 按原预览号、请求号和会话核对，执行回报丢失后按原任务查询。[受理接口](../../src/native-spread/execution.ts#L54) · [规则](../../src/native-spread/rules.ts#L298) |
| 期权 RFQ | 自有执行域在发包前持久化 `CreationUnknown`、`ExecutionUnknown` 或 `CancelUnknown`。创建按请求号和场所询价关联号去重，执行与取消以原询价和报价身份核对，成交归入原期权任务账本。[期权引擎](../../src/options/engine.ts#L792) |
| CrossEx | supervisor 每次从当前执行端取确认、撤单或状态入口。`live_requests` 保存意图和原号，账户写者登记守住签名前的未决委托。查询原编号区分明确未提交及仍待核对的结果。[服务适配](../../src/service/crossex.ts#L457) · [确认与恢复](../../src/vendor/crossex/live-runtime.mjs#L841) |
| Ondo | 启动、停止和清退进入 Market Maker 执行域，由账户锁、配置修订、运行会话、风险及撤单核对约束。停止比对页面所见的运行会话，恢复状态保存原挂单证据。[服务](../../src/service/ondo.ts#L63) · [挂单引擎](../../src/vendor/ondo/mm.mjs) |
| ASTER | 划转和 ADL 把原请求号与会话写进主库 `commands`，并按写者事务接受状态变化。GTX 拆单在自己的 SQLite 事务登记请求和结果，摘要含会话。暂停与取消仍由原任务状态和写者守卫决定。[划转](../../src/transfer.ts#L701) · [ADL](../../src/adl.ts#L968) · [拆单](../../src/aster/unwind.ts#L1896) |

## HTTP 提取自审

新路由用生产 HTTP 层和本机替身，以测试前缀和公共静态匹配器进入业务处理器。这样可在旧路由仍挂载期间独立验证 RFQ 权限、JSON、请求体、原生详情拒绝重复键、断开中止、20 秒路由配置、CrossEx PUT 和原编号解码及未配置分支。最终集成需用旧公开路径验收新挂载，并复核 `/api/state` 的模块状态和控制面转发。

Windows 原生 `pnpm check` 通过。静态交易 HTTP 新用例 3 项通过，含海力士设置写入与金油读取。公共 HTTP、模块匹配和架构守卫 30 项通过。ASTER 拆单原路径的鉴权、幂等及大写 `PAUSE` 用例通过。复用未改动业务层的原油、海力士、期权及 RFQ 98 项通过结果，以及 CrossEx、Ondo、划转 228 项通过与 23 项跳过的结果。扩大回归时遇到原有只读令牌和 CrossEx 的 POSIX `0600` 文件模式断言、Ondo 创建符号链接和 Linux 专用进程锁，分别适用 Linux CI。海力士旧 HTTP 路径在 Windows 收到 2,000,000 字节的实际请求时直接重置连接，生产装配的分块请求回归已确认原 413 和零次写入调用。路径独立对照覆盖 290 组请求。

## 生命周期清单改动前对齐

本阶段按 R3 登记公开路径、页面模块标志、后台任务、停用探测和初始停止回调。原油组只有一个 `oil` 配置与开关，正忙判断继续核对所有未结束执行、人工处理中的合约锁、规则持仓、待核对任务和未结束原生规则。原生页面标志用执行器选定的能力判断。Variational 续期独立启动和停止，保留移除会话后同步资产状态的顺序。

期权与 CrossEx 已配置但 supervisor 尚未可用时，页面仍可进入并收到既有失败结果，停用探测继续保守拒绝。Ondo 的正常停机在循环内撤单，失败启动路径保留单独的立即清理。ASTER 拆单先停新动作，由原引擎收尾；主账本任务、划转和 ADL 的处理阶段与数据存储生命周期继续由执行器和宿主处理。装配失配可能导致丢失收尾回调、提前释放唯一写者锁或在规则仍持仓时允许停用。中央装配验证原顺序、启动失败清理及立即重试，避免新清单注册出错后留下仍在开放的账本或账户锁。

回退沿用 `v0.166.0`、现有配置和原执行账本。先走既有停止流程，确认在途任务和场所挂单的去向，再以旧版接管。测试使用 Windows 本机替身核对未配置路由、页面标志、现有正忙响应、回调顺序、会话移除和断开时的行为。独立审查和中央挂载的已验证能力见下文。

## 生命周期装配交接

装配仍按当前顺序展开各工厂的条目。初次预检、队列接管、服务退出时关闭账本和释放锁都沿用原步骤。可选模块缺配置时仍登记 HTTP，状态标志按旧协议给出 `false` 或省略。

| 静态入口 | 注入能力 | 配置与页面 | 背景任务与停止 |
| --- | --- | --- | --- |
| [原油](../../src/oil/module.ts) `oilModule(runtime)` | 配置存在时提供 `{ markets: { market: oil.market, hynix: oil.hynix, goldoil: oil.goldoil }, views: oilViews(...), busy: () => oilSwitchBlockers(executor, store.db, oilRules), rules, pnl, hynixCheck, notifyRuleBlocked, log }`，否则传 `undefined`。规则只提供 `tick`、`notices`、`noticeSent`，盈亏只提供 `sample`、`syncLedgers`。通知沿用 `rules-blocked` 类别 | 配置和开关 `oil`，页面标志 `oil` | 原油组行情、持仓、规则、PnL 与调平告警轮询。停用探测调用已有回调 |
| [海力士](../../src/hynix/module.ts) `hynixModule(views)`、[金油](../../src/goldoil/module.ts) `goldoilModule(views)` | `hynixViews(oil, executor, hynixBalance)`、`goldoilViews(oil, executor)`，无原油配置时传 `undefined` | 沿用 `oil` 页面标志 | 轮询与停用归原油条目 |
| [原生跨所](../../src/native-spread/module.ts) `nativeSpreadModule(execution, sources)` | 宿主投影 `nativeConfigured`、`nativeRequestStatus`、`nativeState`、`refreshNativePortfolio`、`nativePreview`、`startNative`、`stopNative`、`nativeLoop`。来源提供会话的 `tradingView`、`update`、`refreshNow`、`remove`，及 `nativeBases`、`details`、`markSessionDisconnected` 回调 | 页面标志 `nativeSpread`，未配置时省略 | 依执行器能力启动原生规则循环 |
| [Variational 会话](../../src/native-spread/module.ts) `variationalSessionModule(session, log)` | 宿主投影会话的 `loop` 和 `stop`，保留异常日志 | 独立条目 | 续期循环，初始停止调用会话停止 |
| [期权](../../src/options/module.ts) `optionsModule(runtime, notices)`、[CrossEx](../../src/crossex/module.ts) `crossexModule(runtime, notices, log)` | 配置存在时宿主投影 `{ views, loop, abort, busy }`，否则传 `undefined`。分别传 `() => optionsSwitchBlockers(options)`、`() => crossexSwitchBlockers(crossex)` 作为 `busy`。通知器投影 `notify` 和 `notifyOnce` | 分别拥有 `options` 和 `crossex` 配置、开关与页面标志 | 已配置时运行现有 supervisor，按当前实例探测正忙，初始停止调用 `abort()`。原 `stop()` 收尾继续由宿主按原顺序等待 |
| [Ondo](../../src/ondo/module.ts) `ondoModule(runtime)` | 有配置时宿主投影视图、`loop` 和 `switchBlockers` | `ondo` 配置、开关及页面标志 | 原采样循环及停机撤单，保留正忙探测。异常启动时宿主仍调用 `close()` |
| [ASTER](../../src/aster/module.ts) `asterLedgerModule(execution, balanceHistory)`、`asterUnwindModule(unwind)` | 宿主投影 `transferHistory`、`setTransferEnabled`、`setTransferConfig`、`adlHistory`、`setAdlConfig`、`restartAdl` 与原余额走势。拆单接受 `views`、`loop`、`beginStop` | 沿用现有配对页面 | 场内头寸管理仍由主执行器负责，拆单条目声明自己的循环与 `beginStop()` |

## 生命周期清单自审

Windows 原生类型检查与清单、交易 HTTP、路由装配、开关及架构守卫 26 项通过。清单替身使用真实临时 SQLite 验证原油开关读取未结束的原生规则，覆盖未配置模块、会话隔离、期权/CrossEx 保守探测与停止顺序、Ondo 循环清退和 GTX 收尾启动。补测海力士静态路由收到声明为 2,000,000 字节的请求头时沿公共读取器返回原 413 和 JSON。原客户端实际传满 2,000,000 字节的 Windows 连接重置仍可复现。

原生会话、CrossEx 和 Ondo 原 HTTP 与停止替身共 8 项通过。CrossEx 两项涉及 Linux 账户进程锁的用例由 `11853f4` 的 Ubuntu 测试分片覆盖。中央联验和独立复核已覆盖生产挂载、原路径、停用判断以及异常启动后同目录重试。

## 最小能力复核

R3 复核发现原油清单持有完整运行时和主库对象，超出轮询和正忙判断的实际需要。原油清单改接三项市场能力、现有正忙回调及循环所需的既有规则和盈亏方法，由宿主保留库、连接器与锁。原生跨所和 ASTER 的执行接口、共享 Variational 会话和通知器也由宿主投影具体方法，凭据读取和关停继续沿原归属。此调整影响装配输入，若遗漏方法会使轮询、查询或停用探测失效。以替身和临时账本核对原循环、正忙、会话与停机回调，回退仍用 `v0.166.0` 和原账本。

Windows 原生类型检查通过。清单、停用探测、架构守卫 20 项通过，原油、海力士、金油的轮询与规则通知定向 7 项通过。原油清单测试只传三项市场能力、规则回调和正忙调用，仍能按原临时账本检测和解除未结束原生规则。

联合快照 `521a8a3ffe7484ae2020e5c0672fdc24c9192ecd` 的清单、路由、停用和架构回归 27 项通过，另有 ASTER 鉴权/幂等、Ondo 停止与同目录装配失败重试 3 项通过。对同一快照，仅复制测试替身，并用顶层 `moduleHttp` 在旧公开路径直接挂载业务处理器。期权 RFQ、原生详情中止、CrossEx PUT、海力士 413、ASTER GTX/ADL/划转共 7 项通过。此快照覆盖生产 HTTP 调度。随后完成正式宿主的能力投影和 Ubuntu 全量测试。

同一 R3 复核继续收窄期权与 CrossEx 停用边界。宿主用现有探测函数生成 `busy()` 闭包，每次读取 supervisor 的当前实例。业务清单取得探测结果、原视图、原循环和初始停止能力。若装配漏掉探测，未启动或有未决交易时可能错误允许停用。验证重复探测调用、启动失败守卫和原停机次序，回退仍用 `v0.166.0` 和现有各域账本。

Windows 原生类型检查、清单、停用探测及架构守卫 20 项通过。替身在两次停用判断中分别调用现有探测函数，期权与 CrossEx 未启动时都拒绝停用，初始停止和循环收尾的顺序仍通过。生产宿主投影通过独立复核。Linux 账户锁在 `11853f4` 的 Ubuntu 测试分片验证。

## 最终候选的资产与 Ondo 装配

固定父提交 `59c304380617f81750927f320c3355d2b9f524e4` 的独立审查指出两处 P2，按 R3 处理。资产 HTTP 仅需要自身账本方法和资产层已封装的共享会话操作，Ondo 清单仅需要 HTTP 视图、采集与清退循环、正忙探测。宿主用显式对象提供这些能力，保留原来的关闭、链上核验和原生会话断开处理。资产写入仍经过原来的账本锁和会话同步，Ondo 停机仍由原循环撤单。遗漏方法可能导致原公开路径或停机清退失败。

配置、凭据、账本和页面协议沿用候选格式。本阶段核对使用正式 `v0.166.0` 作为回退基线，提交 `0524cd480278650358c6dc14eff31a24082429b0`。按原流程结束在途任务并核对 Ondo 委托后，以相同数据目录接管。此次不调整链上核验、原生会话流程或资产账本实现。Windows 本机替身覆盖生产装配、资产读取与共享会话以及 Ondo 路由和停止。

Windows 原生 `pnpm check` 通过。生产装配、交易模块清单、资产路由和共享会话共通过 27 项，跳过 1 项 Linux 服务用例。Ondo 配置、导入、路由和模块停止共通过 8 项。生产入口回归检查两个工厂实际收到的方法列表，并验证原资产路由、共享会话未配置时的错误、Ondo 状态和正常停机。独立复核在 `9799141` 关闭两项 P2，装配 15 项、定向 10 项及后端类型检查通过。两项依赖 POSIX 的用例在 Windows 与正式 `v0.166.0` 同样失败，在 `11853f4` 的 Ubuntu 测试分片通过。[Ubuntu 联合验收](https://github.com/hxx344/trading-platform/actions/runs/47163475133)
