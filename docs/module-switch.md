# 设置页模块开关

用户要求（2026-12-03）：设置页应支持调整模块的开启与关闭。此前模块只能经「从工作台导入」启用，要停用得手改 `config.json`。

- 状态：已实施，首批 7 项随 v0.155.0 发布（审查记录 [reviews/2026-12-03-module-switch.md](reviews/2026-12-03-module-switch.md)）；Wave 4 扩围新增 7 个无需独立 systemd 单元的默认开启模块（详见 [architecture-refactor.md](architecture-refactor.md)）。
- 等级：R3（root 导入助手写 `config.json`、服务重启、部署激活；关闭的模块里有下单、对冲、自动汇报与告警调度）。
- 回滚版本：
  - 首批版本回滚至 v0.152.1（`sudo bash install.sh --version v0.152.1`）。**回退前先在设置页把关闭的模块全部开启**（或手工删掉 `config.json` 的 `disabledModules`）：v0.152.1 不认识这个键，配置检查失败，安装脚本因此也不会自动回退。`"news": false`、`"varScreener": false` 旧版本认识，不用处理。库结构没有变化。
  - Wave 4 扩围回滚至 v0.312.0（`sudo bash install.sh --version v0.312.0`）：**回退前先在设置页把关闭的新增 7 个模块（`optionsIv`、`fundingArb`、`tokenRegime`、`capYt`、`dailyReport`、`replay`、`analytics`）全部开启**（或手工从 `config.json` 的 `disabledModules` 中删掉它们），因为 v0.312.0 的 `disabledModules` 仅认识 `oil`、`options`、`monitor`、`asset`，遇到新增成员会在 `--check-config` 阶段失败。未关闭任何新增模块时 `config.json` 与 v0.312.0 100% 兼容，无新顶层键、无库结构变更。
- 影响面：`src/service/config.ts`（`disabledModules`、`disabledDefaults`、`isDefaultModuleDisabled`、`activeConfig`）、`src/service/module-config.ts`（`DISABLED_DEFAULT_MODULES` 固定清单）、`src/service/module-switch.ts`（状态与计划）、`src/service/module-guard.ts`（受理前拦截）、`src/service/module-registry.ts`（声明式模块清单、fail-closed 忙碌探测与禁用 404 桩）、`src/service/domain-assembly.ts`（按开关跳过默认开启模块初始化）、`src/service/import-channel.ts`（请求 `action: 'modules'`）、`src/service/import-helper.ts`（`handleModules`）、`src/service/main.ts`（顶层装配与 `/api/status`）、`web/src/settings/ModuleSwitches.tsx`、`web/src/settings/module-switch-form.ts`、`web/src/settings/import-request.ts`（与导入面板共用的请求与轮询）、`web/src/settings/ImportPanel.tsx`、`web/src/settings/SettingsPage.tsx`、`web/src/App.tsx`、`scripts/dev-settings.ts`。各模块交易逻辑、密钥文件、安装脚本与 systemd 单元都不变。

## 1 范围

| 模块（页面上的名称） | 键 | 关闭的写法 | 关闭后的影响 |
| --- | --- | --- | --- |
| 执行账户（原油、海力士、金油、原生跨所套利） | `oil` | 加入 `disabledModules` | 三个页面停用，原生跨所套利不能再用 Binance / Bybit / OKX 账户下单；交易所里已有的持仓与挂单不会被平掉或撤销 |
| 期权 | `options` | 同上 | 页面停用，定时开仓、任务执行与对账停止；期权持仓不会被平掉 |
| 行情监控 | `monitor` | 同上 | 行情监控、合约价差、链上折价套利的采集与告警停止；资金费组合和原生跨所详情用到的合约价差行情一并停止，原油与海力士的盘口改为逐次读取 |
| 资产账本 | `asset` | 同上 | 「资产」「持仓」页面停用，账本同步停止，账本数据保留 |
| 快讯与异动行情 | `news` | `"news": false`（开启时删掉这个键） | 「快讯」页面与「异动行情」页签停用，不再连接 EQN |
| CrossEx | `crossExKoru` | `"crossExKoru": false`（开启时删键） | 有活动计划、在途请求、待核杠杆或本模块持仓时拒绝关闭。关闭后不采集、不派发。旧 `crossex` 键仍拒绝加载 |
| Var 标的筛选 | `varScreener` | `"varScreener": false`（同上） | 页面停用，原生跨所套利的标的列表退回内置清单 |
| 期权 IV 监控 | `optionsIv` | 加入 `disabledModules`（默认开启，无需配置块） | 期权页「IV 监控」页签、Deribit IV 采集与飞书 IV 告警停用；已有历史库保留 |
| 跨所资金费套利监控 | `fundingArb` | 同上 | 「跨所资金费套利」页面、12 所全市场费率扫描、自选跟踪与飞书告警停用；已有历史归档保留 |
| 币种阶段研判 | `tokenRegime` | 同上 | 「币种阶段研判」页面、初筛雷达、四维持续追踪与飞书异动告警停用；已有历史库保留 |
| Cap YT 监控 | `capYt` | 同上 | 「Cap YT 监控」页面、Pendle `YT-stcUSD` 链上采集与告警停用；已有历史库保留 |
| AI 每日汇报 | `dailyReport` | 同上 | 「AI 每日汇报」页面、无头 `agy` 日报生成、定时调度与飞书日报推送停用；已有报告记录保留 |
| 历史回放 | `replay` | 同上 | 「历史回放」页面与 `/api/replay/*` 接口停用；不影响已录制的底层行情数据 |
| 绩效归因 | `analytics` | 同上 | 「绩效归因」页面与 `/api/analytics/*` 聚合接口停用；不影响各业务模块原始流水 |

不在开关里的：

- **保证金平衡配对**（划转与 ADL）：已在 v0.244.0 随 ASTER 配对整体下线（[pair-removal.md](pair-removal.md)）；`config.json` 里留下的 `pairs` 接受并忽略，不是模块，不进开关。
- **DEX 价差**（`varLighter`）：启停要安装或卸载独立的 systemd 服务并迁移 `varlighter.sqlite`，只有 `install.sh` 做得了（[dexspread.md](dexspread.md) 11 节）。
- **CrowdSec 拦截统计**：依赖独立的只读 systemd 采集单元（`trading-platform-crowdsec.timer` / `.service`）并承担主机安全审计入口，保留为常驻运维视图，不进模块开关（[crowdsec.md](crowdsec.md)）。
- **Apyx 监控与实盘执行**：涉及专用链上金库合约、Safe 授权与循环贷状态机，边界由独立域维护（[apyx.md](apyx.md)），不进通用模块开关。
- **除息套利（`exdivArb`）**：自有路径 A/B/C 执行引擎、自动规则与多所仓位归属，在模块页内管理启停，不进通用模块开关（[exdiv-arb.md](exdiv-arb.md)）。
- **MEV 套利**：在自己的页面启用、停止实盘和移除热钱包，命令行是 `--set-mev` / `--unset-mev`（[mev.md](mev.md)）。
- **CEX 接针（已下线）**：已彻底移除并归档至 [archive/cex-wick.md](archive/cex-wick.md)（原 `aster-wick` 归档至 [archive/aster-wick.md](archive/aster-wick.md)）；旧 `config.json` 中残留的 `cexWick` 块平滑忽略，不进开关。
- **资金费组合**：在自己的页面设置里开关，不需要重启。
- **未配置的模块**：`config.json` 里没有对应的块，面板显示「未配置 / 先导入」，接入仍走「从工作台导入」（[module-import.md](module-import.md)）。开关不替用户生成配置或密钥。

## 2 配置

```json
{ "oil": { "accounts": [ ... ] }, "asset": {}, "disabledModules": ["oil", "fundingArb", "analytics"], "news": false }
```

- `disabledModules`：不重复的列表（空列表等同于不写），成员分为两类：
  - **配置块托管模块**：`oil`、`options`、`monitor`、`asset`，要求对应的顶层配置块必须存在（旧版残留的 `ondo` 会在解析时平滑忽略）；
  - **默认开启的无配置块模块**：`optionsIv`、`fundingArb`、`tokenRegime`、`capYt`、`dailyReport`、`replay`、`analytics`，默认处于开启状态，**无需新增顶层 `config.json` 配置键**，仅在关闭时写入 `disabledModules`。
  - 助手按 `module-config.ts` 定义的固定顺序写入，列表为空时删掉 `disabledModules` 键。未显式写入时与旧版配置 100% 等价（全部默认开启）。
- 关闭的块与密钥文件里的对应内容原样保留，`parseServiceConfig` 照常校验它们（`--check-config` 也是），所以重新开启不会因为旧配置失败，也不需要再导入。
- 服务启动时用 `activeConfig(config)`：去掉被关闭的配置块，并将被关闭的默认开启模块记入运行时只读字段 `disabledDefaults`；装配阶段由 `domain-assembly.ts` 与 `module-registry.ts` 跳过对应模块的运行期初始化、后台循环与前端导航入口，并对已禁用接口返回确定性 404。
- `--check-config` 的输出末尾以「已关闭：…」列出全部停用模块（含新增 7 项）。
- 备选方式：手工编辑 `config.json` 的 `disabledModules` 后执行 `sudo bash install.sh`。

## 3 页面与请求

设置页在「从工作台导入」下面加「模块开关」面板（`web/src/settings/ModuleSwitches.tsx`）：每行是模块名、关闭后的影响、状态（已开启 / 已关闭 / 未配置）和一个按钮。点按钮弹确认框（关闭为危险色，写明影响、配置与密钥保留、服务重启约半分钟且期间交易与监控暂停），确认后一次只提交一个模块。只在服务有导入助手目录时显示（`/api/status` 带 `modules`）。

- 请求：`POST /api/import`，`{ "action": "modules", "modules": { "<键>": true|false } }`。`modules` 只接受上表的 14 个键与布尔值，不能与导入内容（账户、`monitor` 等）混用，也不能用于其它 `action`。
- 结果：与导入相同的 `GET /api/import` 轮询（`running` → `restarting` → `done` / `failed`），多一个 `modules` 字段（改后的各模块状态）。服务重启期间的 401 / 断线照导入面板的做法继续等（`web/src/settings/import-request.ts`，两个面板共用）。
- 请求体、确认文案、影响说明在不依赖 DOM 的 `web/src/settings/module-switch-form.ts`。

## 4 受理前的拦截（服务进程）

服务在把请求交给助手之前调用 `guardModuleSwitch`（`src/service/module-guard.ts`）。所有具有在途任务、告警调度或活跃持仓状态的模块均在运行清单（`src/service/module-registry.ts`）中注册各自的 fail-closed 忙碌探测。开关所用的键、默认值和顺序由 [固定配置清单](../src/service/module-config.ts) 提供，导入助手通过同一清单校验交接请求。服务只在关闭当前开启的模块时检查忙碌状态。

| 模块 | 不能关闭的情形 |
| --- | --- |
| 执行账户 | 执行器有未结束的任务；有待人工处理、还占着合约锁的任务（确认处理的入口在这些页面上，关闭后就没有了）；原油 / 海力士实盘规则仍启用，或已停用但留有持仓、待核对的任务、处于待人工核对（L205）；自动规则库读不出；主库里有未结束的原生跨所套利规则（不区分场所，只用 Var 的规则也算） |
| 期权 | 引擎报告有进行中的任务、委托或 RFQ；定时开仓仍开着；引擎还没启动成功（后台重试中，上次运行留下的任务与委托无法确认） |
| CrossEx | 有活动开平仓计划、在途请求、待核杠杆或本模块持仓（由 `crossEx.busyReasons()` 提供） |
| 期权 IV 监控 | `optionsIv.monitor.alertsView()` 不可读、存储不可用（`storageAvailable === false`）、飞书告警仍在启用中（`config.enabled === true`），或探测抛错（fail-closed） |
| 跨所资金费套利监控 | `fundingArb.views.alertsView()` 不可读、存储不可用（`storageAvailable === false`）、飞书告警仍在启用中（`config.enabled === true`），或探测抛错（fail-closed） |
| 币种阶段研判 | `tokenRegime.views.alertsView()` 不可读、存储不可用（`storageAvailable === false`）、飞书告警仍在启用中（`config.enabled === true`），或探测抛错（fail-closed） |
| Cap YT 监控 | `capYt.views.alertsView()` 不可读、存储不可用（`storageAvailable === false`）、飞书告警仍在启用中（`config.enabled === true`），或探测抛错（fail-closed） |
| AI 每日汇报 | `dailyReport.view()` 不可用（存储未就绪）、存在正在生成的日报任务（`running !== null`）、存在在途飞书重发请求（`POST /api/daily-report/reports/:id/resend` 计数 > 0）、或定时自动汇报仍处于开启状态（`settings.enabled === true`） |
| 历史回放 | 存在在途回放计算请求（`POST /api/replay/run` 计数 > 0） |

- 拒绝时回 409 `module_busy`，消息列出每条原因；探测本身抛错按「无法确认」处理（fail-closed），同样拒绝。期权一直起不来又要停用时，用第 2 节的备选方式手工编辑。
- 未配置的模块回 409 `module_absent`，不生成请求文件。
- 行情监控、资产账本、快讯、Var 标的筛选、绩效归因没有会留下在途资金操作或后台定时告警/生成任务的状态，不拦截；影响写在确认框里。
- 这是一次性检查：从受理到服务停止之间新发起的操作，由服务正常的停止流程处理（与导入、在线更新引起的重启相同）。
- 关闭不会平仓或撤单。持仓留在交易所，要处理就先处理再关，或重新开启后处理。

## 5 导入助手

`handleModules`（`src/service/import-helper.ts`），与导入共用撤销记录、服务账户身份的配置检查、重启与健康检查：

1. 读 `config.json`，用 `planModuleSwitch` 算出改后的配置；没有变化就回「已是目标状态」，不写、不重启；未配置的模块在这里再拒绝一次。
2. 写撤销记录，再写 `config.json`。密钥文件的内容不改；工作台完全不读。撤销记录与导入的相同：root 所有、权限 600，里面是 `config.json` 与密钥文件两份原文，另带 `kind: "modules"`。恢复时两个文件都按原文重写（密钥文件内容不变），所以记录里的密钥原文不能省。
3. 以服务账户执行 `--check-config`，不通过就恢复原文件，不重启。
4. 重启服务并等健康检查；没起来就恢复原文件再重启一次，结果里说明服务是否恢复正常。
5. 助手在写入与应答之间被中断时，下次启动或 `--recover` 按撤销记录恢复，应答按 `kind` 写成模块开关的结果（不带导入与资产账本的提示）。

限制：助手沿用导入对密钥文件位置的检查，`secretsFile` 不在配置目录或属主不对的部署，开关会失败并提示「不自动改写」，配置不变；这类部署用第 2 节的备选方式。

与导入的关系：导入在现有配置上增改，`disabledModules` 原样保留；给一个已关闭的模块再导入账户不会把它打开，开启仍在本面板；这时导入结果写「已写入，但该模块在设置页「模块开关」里是关闭的，开启后生效」，预览里行情监控写「已配置（在「模块开关」里关闭）」。

## 6 测试与验证

- `test/module-switch.test.ts`：配置解析与 `activeConfig`（含新增 7 项默认开启模块与向后兼容）；开关计划（14 项固定顺序、空列表删键、默认开启项、不改入参、未配置拒绝）；请求校验；助手的成功、无变化、未配置、启动失败后恢复并再重启、配置检查失败后恢复、重启时被中断后按撤销记录恢复；受理前拦截（原因合并、探测抛错 fail-closed、未配置、不该探测的情形）；待人工处理且占着合约锁的任务计数；页面每行的请求（14 项全部覆盖）被服务端接受且确认文案准确。
- `test/service.test.ts`：`/api/status` 带完整 14 项 `modules`；未配置模块 409 且不生成请求文件；通过 `disabledModules` 关闭新增默认开启模块后 `/api/shell` 隐藏导航入口且对应路由返回 404；AI 每日汇报开启定时汇报时提交关闭请求被 409 `module_busy` 拦截。
- 浏览器：`pnpm build:web; node scripts/dev-settings.ts [--port 4736]`（替身助手：配置在内存里，阶段 1 秒与 3 秒后推进），打开 `#/settings`。在无头 Chromium 1280×800 与 390×844 宽度验证全部 14 项模块开关展示、确认弹窗、忙碌拦截提示、开关切换及 0 横向溢出与 0 CSP/页面错误。
- 只能在 Linux 上验证的：root 助手以服务账户身份检查配置、systemd 下的重启与恢复，由 CI 的单元测试与真实 systemd 验收覆盖导入助手的同一条路径；模块开关请求本身没有单独的 systemd 场景；撤销记录写入失败、恢复原配置本身失败两条路径没有单独的测试（与导入共用 `replaceOne` 与留给 `--recover` 的处理）。
