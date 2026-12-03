# 静态模块能力声明审查

日期 2026-12-04。实施基线为 `5ceca671ca1f56201bb1610e4c18777290816934`，回滚版本为正式 `v0.166.2`（`7feecb5`）。按 R3 处理，影响执行路由绑定、模块停用前的在途检查、停止通知及独立服务资源回收。

## 改动前对齐

- 用户继续使用原有页面、接口、只读令牌和设置页模块开关。生产宿主在监听之前检查每项声明及已经投影的实际能力。缺配置、已停用、已配置但尚未就绪时，保留各入口现有的提示、开关和恢复方式。
- 范围涉及执行面静态模块、market 的公开操作组和 DEX 所属装配。按模块登记原有 HTTP 路由、配置键、页面状态、循环、停止及忙碌检查。保留主 SQLite 和 ASTER 原有同库关系、ASTER GTX 独立账本、MEV 位置、旧原油和海力士规则，以及各进程的账户、权限和数据库归属。
- 错误装配会让原接口失效、漏查在途任务或漏发停止通知。声明缺项、错配、重复或超出权限范围导致启动失败，沿用启动失败的清理路径。正常关停继续停止受理并等待在途流程排空，已受理任务由原业务与原记录接管。
- 回退使用 `v0.166.2` 正式包并保留配置、凭据、数据目录及所有 SQLite 文件。沿用原流程停发，先核对未决任务，正常停止旧写者后按原编号恢复。本清单变更无需回退数据或设置。
- Var 筛选与快讯迁移及跨域交易回执由相邻批次验收，交给统筹核对合并后的生产装配。真实账户、真实交易、服务器部署及 Ubuntu 集成验收由本地提交范围排除。

## 公用绑定接口

`src/module-capabilities.ts` 提供 `bindOwnedModuleCapabilities(host, name, checks, { owner, capabilities }, bindings)`。宿主独立提供实际宿主名、本域已知字段及值检查。静态声明指定 `owner`，并逐项写 `required`、`optional` 或 `absent`，省略表示不提供。把领域工厂返回的窄投影传给绑定函数。通过校验的原值进入实际路由或运行器。启停条件用配置和宿主已知的启动条件表达，运行时状态继续由现有视图与探测回调提供。

```ts
const book = createBookOperations();
const books = bindOwnedModuleCapabilities(
  'market', 'market.books',
  { call: isModuleCallback, stream: isModuleCallback, close: isModuleCallback },
  { owner: 'market', capabilities: { call: 'required', stream: 'absent', close: 'absent' } },
  { call: book.call },
);
```

market 继续负责现有协议对不支持流的拒绝，监控与排行共用行情源，Ondo 与 CrossEx 共用场所适配器。执行面的观察代理声明 HTTP、配置、开关和页面状态。联合装配继续登记执行面观察代理的续期和关停回调。DEX 在本域绑定页面、令牌写入及摘要、告警、账户摘要和采集循环，崩溃状态仍由宿主提供。执行面只接收 DEX 转发和连接续期所需的投影。

以 DEX 为例，校验页面、令牌租约、告警、只读账户摘要和循环。校验通过后打开本域数据库并沿用同一个 holder。

```ts
const { run, ...boundHandlers } = bindOwnedModuleCapabilities('dex', 'dex.varLighter', {
  page: isModuleCallback, trade: isModuleCallback, token: isModuleCallback, tokenDigest: isModuleCallback,
  alerts: isModuleCallback, accounts: isModuleCallback, run: isModuleCallback,
}, { owner: 'dex', capabilities: {
  page: 'required', trade: 'required', token: 'required', tokenDigest: 'required',
  alerts: 'required', accounts: 'required', run: 'required',
} }, { ...handlers, run: runVarLighter });
```

## 联合装配接缝

- public 提交 `e6b3bf3` 在 `src/market/modules.ts` 一次校验八个真实工厂返回组，覆盖既有盘口、期权、排行、监控、两组场所及 Var/EQN。同形状错归属及错型回调用例在 public 批。本轮执行面补丁无需再移植一套行情校验。初始提交提供的 `src/market/protocol.ts` 可缺省 `stream` 和 `src/market/server.ts` 的无订阅拒绝继续供联合代码使用。
- public 批收口 `src/market/{books,funding-ranking-data,monitor-data,module-capabilities,options-data,venue-feeds}.ts`，晚于初始提交的工厂局部校验。监控返回排行的 `fundingFeed` 和 Var 的 `screenerFunding`，两者由组合入口给各自读端。实际注册只暴露监控的操作回调。Ondo 和 CrossEx 共用一个注册对象。
- `src/service/main.ts` 保留 public 批的观察初始化、启动故障清理和声明条件。其执行面桥在观察已启用且提供启动选项时提供 `run` 和 `beginStop`。`news` 和 `varScreener` 的明示 owner 与这两个回调一起核对。运行态继续经过原 HTTP 会话和只读令牌。
- 初始提交和 DEX 批在 `src/dex/modules.ts` 共用打开 SQLite 前检查的顺序。联合候选采用 DEX 批的 `owner: 'dex'`、独立 `trade` 及既有 `page`，由该批调整 `test/module-host-capabilities.test.ts` 的 DEX 替身和诊断名称。本轮执行面补丁未再修改这两个文件。

## 验收

- Windows 原生 `pnpm check` 和 `git diff --check` 通过。
- 公用校验 2 项通过。执行面组 32 项通过。排行可选读能力调整后复跑受影响的执行面和行情路由 24 项，通过。覆盖真实启动、缺模块、错投路由、多余循环、未知模块、原会话与令牌、未就绪的 409 停用拒绝、已停用的原 404、清退和同目录重试。
- market、DEX、运行清退和架构组 41 项通过，3 项 Linux 库复制测试按平台跳过。新增宿主验证 3 项通过，包含盘口新增订阅被真实组装拒绝和 DEX 缺令牌摘要时在打开库前拒绝。架构、Ondo 和 CrossEx 公开适配组最后一轮 19 项通过。控制面连续性替身 1 项通过。
- 此范围使用本机 HTTP、命名管道、临时 SQLite 和替身。待联合候选独立审查与 Ubuntu CI。真实账户、真实交易和生产部署未运行。

## 并行批核对

- 在 public 提交 `d3b4ffef` 的实际 `createMarketModules` 入口拦截两个工厂的参数并继续装配原工厂。默认 EQN 参数为空。Var 只取得 `externalFunding`，读取源只含 `quotes` 和 `running`。两组登记的 IPC 能力均为 `call`、`stream` 和 `close`。此用例在 public 源码上通过，联合候选还需保留这一断言。
- 早期 public 固定版的观察校验位于主库打开及监管器启动之后，失败会绕开资源清退。`e69d778` 已纳入 public 修正，观察校验失败时关闭主库并等监管器释放资源。合流后复跑了失败、释放账户和同目录重启用例。
- DEX 批编号写入的独立入口使用 `trade`。原生测试已经覆盖本批的打开 SQLite 前检查顺序与既有 DEX 路由。新回执和 `trade` 的同号核对必须在联合代码上运行。共享合同的源文件及测试由共同提交 `270b180` 或其等价摘取提供。
- 使用仓库分片函数核对新增的两个测试文件由现有 glob 收录，各只进入一个分片。Windows 下得到公用合同 8/8、宿主合同 1/8。没改分片脚本。
- Codex Security 差异工具无法解析当前 Windows 链接工作树的 HEAD，未生成扫描报告。固定差异自审核对了鉴权、只读令牌白名单、模块开关和 root 交接、执行关停及基线 DEX 协议的源文件。原有替身权限和停止用例通过。正式独审和 Ubuntu 验收待统筹。

## 宿主归属增量

按 R3 复核。生产执行面、market 和 DEX 各自提供自己的实际宿主标识，模块声明显式记录 owner。即使回调形状完全一致，交给另一个宿主也会在监听前被拒绝。DEX 宿主在开库前校验，执行面由装配失败路径清退已经打开的资源。默认关闭和未就绪逻辑沿用本批前述约定。回退版本仍为 `v0.166.2`，无需迁移配置、接口或账本。

独审复现三种错误绑定绕过原装配门禁。正确的 options 模块键配上空路由组、不可调用的处理器或无效方法仍能通过旧校验。归属增量同时在现有 HTTP 注册器校验实际路由与回退组，并拒绝装配遍历不可见的声明键。错误应在监听前报告，由原路径清理已打开的资源。修正不改变路由优先级和已声明的真实入口。

独审同时确认，替换投影后漏掉原生状态读取或直接替换行情工厂的返回对象，原门禁仍会启动。执行面复用已有的原生与 ASTER 窄投影，在交给工厂前核对实际回调。期权状态路由定义由 HTTP 工厂和静态清单共享。行情工厂返回值的检查由 public 批完成。

### 本轮固定差异验收

- 基于 `aba39da` 的执行面补丁。变更落在清单登记、执行回调投影与共享 HTTP 注册器。涉及设置时只校验执行模块声明中的配置键、开关键和页面标志。主 SQLite 与 ASTER 同库、各领域状态库位置及归属、SQLite 表和迁移、交易请求与签名、原油与海力士规则、MEV 位置、会话和只读令牌、root 设置交接、四进程入口均沿用原实现。
- 在正常 `startService` 中保留真实 options 模块键，分别注入空路由组、布尔处理器、无效方法和缺失状态入口，并注入省略 `nativeState` 的真实原生工厂投影。同一入口拒绝错误归属和不可枚举键。定向测试中，每次失败均早于监听，主库和资金费组合库各关闭一次，随后可以用同一目录正常启动和关闭。隔离用例仍保留期权和 CrossEx 已停用的 404、已配置未就绪的 503 及正忙时的 409。另覆盖非法路径、前缀及非函数回退处理器。
- 初版执行面提交 `15fe2f2` 在 Windows 原生通过执行面及路由 35 项、公共能力、运行清退和控制连续性 8 项、`pnpm check` 及 `git diff --check`。

### 叠加合流基线复验

- 将执行面补丁叠到 `e69d778f6a41ea08f3e0c71584e189d643a309ad`。冲突处保留 public 的观察 `run`、`beginStop` 以及启动失败清退。期权已存在的独立域查询回调、会话标识投递、写入和授权由合流基线提供，该补丁复用期权状态原路由定义。
- `test/module-host-capabilities.test.ts` 增加公开工厂实参断言，通过正常的 `createMarketModules` 调用两个真实工厂并读取已注册的能力接口。EQN 工厂收到 `undefined`，Var 的唯一能力选项是 `externalFunding`，读源只返回 `quotes` 和 `running`。保留原 DEX 用例，由 DEX 批次适配其替身和诊断。
- Windows 原生验收共 63 项通过。执行面、路由、运行清退、控制连续性及独立域交易查询 51 项，行情宿主选定 7 项，公开观察启动、停机和回退 5 项。另通过 `pnpm check` 及差异检查。最终独立复核、整套 Ubuntu CI、systemd、真实账户和生产发布由统筹覆盖。

## 装配失败时释放 MEV 数据库

以 `aef2d7d` 为本轮基线，按 R3 复核交易状态库的句柄归属。二轮独审用预建的 `mev.sqlite` 在 Windows 真实执行服务入口复现：原生投影缺少 `nativeState` 时启动被拒绝，MEV SQLite 句柄仍打开，改名返回 `EBUSY`。补正限定在监听前的装配错误分支。按 MEV 原有关闭方式释放句柄。MEV、资金费组合、ASTER 拆单和宿主清退四项各自尝试，启动仍返回原装配故障。

回退使用 `v0.166.2` 并保留配置及全部数据文件。此增量沿用 MEV 的库位置、业务、正常停止和回执语义。真实账户、生产部署和 Ubuntu 集成复验仍由统筹另行处理。

## 期权路由合同复核

二轮独审在 `aef2d7d` 复现两个启动缺口。只将期权停单的 POST 换成合法 GET 时，正确的模块键和状态入口让装配通过，实际 POST 从 503 变为 404。正则停单路由把 handler 设为不可枚举时也能启动，注册器的展开丢失处理器，实际请求返回 500。按 R3 复核全部期权读写动作及回退。静态路由定义应同时供 HTTP 工厂和装配门禁使用，错误方法、入口或处理器在监听前诊断，并沿用启动失败清退。既有鉴权、请求主体、动作与回执查询保持按原路径处理。若须回退，使用 `v0.166.2` 并保留配置与账本。本轮核对使用真实执行入口及本机 HTTP 替身，生产验收另由统筹负责。

### 二轮固定修订验收

- 本轮提交基于 `c56ec6184827074745cbe93e91bc418befe587da`。期权的 12 条精确或正则路由来自同一组定义。真实装配核对完整方法、路径和回退集合。共享注册器把实际校验后的方法、路径、处理器及超时用于注册，沿用合流基线的可信编号标记和交易查询接线。
- 把真实停单路由改成 GET 时，启动在监听前返回错误。将真实停单处理器设为不可枚举后，同目录正常启动，已登录 GET 返回 404，POST 缺请求标记返回 403，带标记的 POST 到达未就绪处理器并返回 503 `options_unavailable`。
- 对预建 `mev.sqlite` 注入原生投影缺项，拒绝后立即改名再复原成功。额外注入 MEV 关闭回调异常时仍报告原装配错误，并关闭资金费组合、ASTER 拆单和主库。最后同目录重启保留原 MEV 记录。
- 真实行情工厂仍只取得公开读能力。合流后的 Var 能力应答同时核对 `active: false`，EQN 仍校验原协议字段。DEX 归属和令牌摘要负例沿用合流版本并通过。
- Windows 原生 `pnpm check`、差异检查和 91 项定向测试通过。执行面与路由 36 项，合流启动、公开观察、HTTP 和交易请求 53 项，用隔离的 v0.166.2 源码补跑回退两项并通过。最终独审和 Ubuntu CI 仍待统筹。

## 装配失败时的宿主清退

最终独立复核在启动失败路径发现 P2。摘要库关闭后若回调抛错，旧 `closeBeforeRuntime` 会跳过通知、执行器、主库和账户锁的后续清退。这条路径涉及主库和交易账户的独占，按 R3 记录。监听前按原顺序尝试每个宿主清退步骤，保留第一个清退错误供现有日志处理，装配拒绝仍用原错误。运行中的 `onStopping` 和 `onStopped` 沿用现有回调。回退使用 `v0.166.2`，保留配置及数据文件。验证使用 Windows 原生临时库和排他锁替身，Ubuntu CI 由统筹执行。

- 在真实 `startService` 中注入原生投影缺项，并让摘要和通知在各自实际关闭 SQLite 后抛错。启动仍返回原装配错误，日志仅记录第一个宿主清退错误。通知库的三个连接均关闭，主库与预建 MEV 库均可立即改名再移回。
- 主账户锁替身拒绝重入，同目录在失败后能再次获得锁，最终完成正常启动及关停。Windows 原生执行装配、宿主能力和运行停机共 33 项通过。`pnpm check` 仍报告合流基线 `test/mev-setup.test.ts:413` 的两处 `TS2352`，由独立域批处理。
