# 静态模块能力声明审查

日期 2026-12-04。实施基线为 `5ceca671ca1f56201bb1610e4c18777290816934`，回滚版本为正式 `v0.166.2`（`7feecb5`）。按 R3 处理，影响执行路由绑定、模块停用前的在途检查、停止通知及独立服务资源回收。

## 改动前对齐

- 用户继续使用原有页面、接口、只读令牌和设置页模块开关。生产宿主在监听之前检查每项声明及已经投影的实际能力。缺配置、已停用、已配置但尚未就绪时，保留各入口现有的提示、开关和恢复方式。
- 范围涉及执行面静态模块、market 的公开操作组和 DEX 所属装配。按模块登记原有 HTTP 路由、配置键、页面状态、循环、停止及忙碌检查。保留主 SQLite 和 ASTER 原有同库关系、ASTER GTX 独立账本、MEV 位置、旧原油和海力士规则，以及各进程的账户、权限和数据库归属。
- 错误装配会让原接口失效、漏查在途任务或漏发停止通知。声明缺项、错配、重复或超出权限范围导致启动失败，沿用启动失败的清理路径。正常关停继续停止受理并等待在途流程排空，已受理任务由原业务与原记录接管。
- 回退使用 `v0.166.2` 正式包并保留配置、凭据、数据目录及所有 SQLite 文件。沿用原流程停发，先核对未决任务，正常停止旧写者后按原编号恢复。本清单变更无需回退数据或设置。
- Var 筛选与快讯迁移及跨域交易回执由相邻批次验收，交给统筹核对合并后的生产装配。真实账户、真实交易、服务器部署及 Ubuntu 集成验收由本地提交范围排除。

## 公用绑定接口

`src/module-capabilities.ts` 提供 `bindModuleCapabilities(name, checks, declaration, bindings)`。领域宿主提供本域已知字段及值检查，静态声明逐项写 `required`、`optional` 或 `absent`，省略表示不提供。把领域工厂返回的窄投影传给绑定函数。通过校验的原值进入实际路由或运行器。启停条件用配置和宿主已知的启动条件表达，运行时状态继续由现有视图与探测回调提供。

```ts
const book = createBookOperations();
const books = bindModuleCapabilities(
  'market.books',
  { call: isModuleCallback, stream: isModuleCallback, close: isModuleCallback },
  { call: 'required', stream: 'absent', close: 'absent' },
  { call: book.call },
);
```

market 继续负责现有协议对不支持流的拒绝，监控与排行共用行情源，Ondo 与 CrossEx 共用场所适配器。执行面的观察代理声明 HTTP、配置、开关和页面状态。迁到 market 后停止在执行面登记观察循环。DEX 在本域绑定页面、令牌写入及摘要、告警、账户摘要和采集循环，崩溃状态仍由宿主提供。执行面只接收 DEX 转发和连接续期所需的投影。

以 DEX 为例，校验页面、令牌租约、告警、只读账户摘要和循环。校验通过后打开本域数据库并沿用同一个 holder。

```ts
const { run, ...boundHandlers } = bindModuleCapabilities('dex.varLighter', {
  page: isModuleCallback, token: isModuleCallback, tokenDigest: isModuleCallback,
  alerts: isModuleCallback, accounts: isModuleCallback, run: isModuleCallback,
}, {
  page: 'required', token: 'required', tokenDigest: 'required',
  alerts: 'required', accounts: 'required', run: 'required',
}, { ...handlers, run: runVarLighter });
```

## 联合装配接缝

- public 批在 `src/market/modules.ts` 登记 Var/EQN。本批现有盘口、期权、排行、监控和场所工厂已在各自返回前校验。保留 `src/market/protocol.ts` 中可缺省的 `stream` 与 `src/market/server.ts` 对无订阅组的原断开行为。新增组可在同一入口接入自己的绑定；不要从 IPC 组名派生回调。
- 两批都改了 `src/market/monitor-data.ts`。保留本批 `Required<MarketOperations>` 和操作绑定，再把排行的 `fundingFeed` 与 Var 的 `screenerFunding` 作为相邻领域的读源返回。在 `src/market/modules.ts` 把这两个读源从传给服务分派的监控操作组拆出。Ondo 和 CrossEx 保留同一个注册对象，行情宿主关闭一次。
- public 批在 `src/service/main.ts` 初始化观察代理时新增 `marketClient`。与本批同文件的清单分开改动。其执行面桥在观察已启用且提供启动选项时提供 `run` 和 `beginStop`，无论由 market 采集还是兼容旧进程时本地采集。合并时在 `news` 和 `varScreener` 声明使用同一条件要求这两项，停用时拒绝多余回调。真实 market 工厂的参数需要直接断言只含公开读，运行态协议继续受原 HTTP 会话和只读令牌约束。
- 两批都改了 `src/dex/modules.ts`。保留 DEX 批显式声明的独立 `trade` 回调及既有 `page`，把这两项连同令牌、告警、账户摘要及循环一起在打开 SQLite 前校验。按本批方式先建立空 holder，绑定通过后用 `openVarLighter` 填充。合并时保留 DEX 最小绑定及本批启动失败测试，测试匹配令牌摘要的缺失字段。

## 验收

- Windows 原生 `pnpm check` 和 `git diff --check` 通过。
- 公用校验 2 项通过。执行面组 32 项通过。排行可选读能力调整后复跑受影响的执行面和行情路由 24 项，通过。覆盖真实启动、缺模块、错投路由、多余循环、未知模块、原会话与令牌、未就绪的 409 停用拒绝、已停用的原 404、清退和同目录重试。
- market、DEX、运行清退和架构组 41 项通过，3 项 Linux 库复制测试按平台跳过。新增宿主验证 3 项通过，包含盘口新增订阅被真实组装拒绝和 DEX 缺令牌摘要时在打开库前拒绝。架构、Ondo 和 CrossEx 公开适配组最后一轮 19 项通过。控制面连续性替身 1 项通过。
- 此范围使用本机 HTTP、命名管道、临时 SQLite 和替身。待联合候选独立审查与 Ubuntu CI。真实账户、真实交易和生产部署未运行。

## 并行批核对

- 在 public 提交 `d3b4ffef` 的实际 `createMarketModules` 入口拦截两个工厂的参数并继续装配原工厂。默认 EQN 参数为空。Var 只取得 `externalFunding`，读取源只含 `quotes` 和 `running`。两组登记的 IPC 能力均为 `call`、`stream` 和 `close`。此用例在 public 源码上通过，联合候选还需保留这一断言。
- public 的 `src/service/observer-modules.ts` 已在初始化时调用共享校验。当前 `src/service/main.ts` 是先打开主库并启动监管器，再准备观察模块。若观察校验抛错，当前外层异常只清理日志和行情客户端。合并时把观察初始化放入释放主库和模块资源的错误路径，并仅投影 `news` 与 `varScreener` 两个配置字段。用启动失败并同目录重试覆盖这段清理。
- DEX 批编号写入的独立入口使用 `trade`。原生测试已经覆盖本批的解锁先后顺序与既有 DEX 路由。新回执和 `trade` 的同号核对必须在联合代码上运行。共享合同的源文件及测试由共同提交 `270b180` 或其等价摘取提供。
- 使用仓库分片函数核对新增的两个测试文件由现有 glob 收录，各只进入一个分片。Windows 下得到公用合同 8/8、宿主合同 1/8。没改分片脚本。
- Codex Security 差异工具无法解析当前 Windows 链接工作树的 HEAD，未生成扫描报告。固定差异自审核对了鉴权、只读令牌白名单、模块开关和 root 交接、执行关停及基线 DEX 协议的源文件。原有替身权限和停止用例通过。正式独审和 Ubuntu 验收待统筹。
