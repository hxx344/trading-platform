# 设置页模块开关

用户要求（2026-12-03）：设置页应支持调整模块的开启与关闭。此前模块只能经「从工作台导入」启用，要停用得手改 `config.json`。

- 状态：已实施，随 v0.155.0 发布；审查记录 [reviews/2026-12-03-module-switch.md](reviews/2026-12-03-module-switch.md)。
- 等级：R3（root 导入助手写 `config.json`、服务重启、部署激活；关闭的模块里有下单与划转的执行账户）。
- 回滚版本：v0.152.1（`sudo bash install.sh --version v0.152.1`）。**回退前先在设置页把关闭的模块全部开启**（或手工删掉 `config.json` 的 `disabledModules`）：v0.152.1 不认识这个键，配置检查失败，安装脚本因此也不会自动回退。`"news": false`、`"varScreener": false` 旧版本认识，不用处理。库结构没有变化。
- 影响面：`src/service/config.ts`（新键 `disabledModules`、`activeConfig`）、新增 `src/service/module-switch.ts`（状态与计划）与 `src/service/module-guard.ts`（受理前的拦截）、`src/service/import-channel.ts`（请求 `action: 'modules'`）、`src/service/import-helper.ts`（`handleModules`）、`src/service/main.ts`（启动时去掉关闭的模块、正忙探测、`/api/status` 的 `modules`、`--check-config` 摘要）、`web/src/ModuleSwitches.tsx`、`web/src/module-switch-form.ts`、`web/src/import-request.ts`（从导入面板抽出的请求与轮询）、`web/src/ImportPanel.tsx`、`web/src/SettingsPage.tsx`、`web/src/styles.css`、`scripts/dev-settings.ts`。划转、ADL、各模块的交易逻辑、密钥文件、安装脚本与 systemd 单元都不变。

## 1 范围

| 模块（页面上的名称） | 键 | 关闭的写法 | 关闭后的影响 |
| --- | --- | --- | --- |
| 执行账户（原油、海力士、金油、原生跨所套利） | `oil` | 加入 `disabledModules` | 三个页面停用，原生跨所套利不能再用 Binance / Bybit / OKX 账户下单；交易所里已有的持仓与挂单不会被平掉或撤销 |
| 期权 | `options` | 同上 | 页面停用，定时开仓、任务执行与对账停止；期权持仓不会被平掉 |
| 行情监控 | `monitor` | 同上 | 行情监控、合约价差、链上折价套利的采集与告警停止；CrossEx 的机会来源、资金费组合和原生跨所详情用到的合约价差行情一并停止，原油与海力士的盘口改为逐次读取 |
| 资产账本 | `asset` | 同上 | 「资产」「持仓」页面停用，账本同步停止，账本数据保留 |
| CrossEx | `crossex` | 同上 | 页面停用，不再下单和核对委托；Gate 账户里的持仓与挂单不会被平掉或撤销 |
| Ondo 挂单奖励 | `ondo` | 同上 | 页面停用，奖励市场采样停止 |
| 快讯与异动行情 | `news` | `"news": false`（开启时删掉这个键） | 「快讯」页面与「异动行情」页签停用，不再连接 EQN |
| Var 标的筛选 | `varScreener` | `"varScreener": false`（同上） | 页面停用，原生跨所套利的标的列表退回内置清单 |

不在开关里的：

- **保证金平衡配对**（划转与 ADL）：每个配对在「配对组」页自己启用、停用。
- **DEX 价差**（`varLighter`）：启停要安装或卸载独立的 systemd 服务并迁移 `varlighter.sqlite`，只有 `install.sh` 做得了（[dexspread.md](dexspread.md) 11 节）。
- **MEV 套利**：在自己的页面启用、停止实盘和移除热钱包，命令行是 `--set-mev` / `--unset-mev`（[mev.md](mev.md)）。
- **Aster 接针**：在自己的页面录入专用账户、启停策略和移除凭据（或由 `config.json` 托管，[aster-wick.md](aster-wick.md)）。
- **资金费组合**：在自己的页面设置里开关，不需要重启。
- **未配置的模块**：`config.json` 里没有对应的块，面板显示「未配置 / 先导入」，接入仍走「从工作台导入」（[module-import.md](module-import.md)）。开关不替用户生成配置或密钥。

## 2 配置

```json
{ "oil": { "accounts": [ ... ] }, "asset": {}, "disabledModules": ["oil"], "news": false }
```

- `disabledModules`：不重复的列表（空列表等同于不写），成员只能是 `oil`、`options`、`monitor`、`asset`、`crossex`、`ondo`，并且对应的块必须存在。助手按这个固定顺序写入，列表为空时删掉键。
- 关闭的块与密钥文件里的对应内容原样保留，`parseServiceConfig` 照常校验它们（`--check-config` 也是），所以重新开启不会因为旧配置失败，也不需要再导入。
- 服务启动时用 `activeConfig(config)`：去掉被关闭的块之后，与从未配置该模块时走的是同一条路径（导航入口、接口 404、后台循环都不出现），没有给各模块另加「已关闭」分支。
- `--check-config` 的输出末尾列出「已关闭的模块」。
- 备选方式：手工编辑 `config.json` 的 `disabledModules` 后执行 `sudo bash install.sh`。

## 3 页面与请求

设置页在「从工作台导入」下面加「模块开关」面板（`web/src/ModuleSwitches.tsx`）：每行是模块名、关闭后的影响、状态（已开启 / 已关闭 / 未配置）和一个按钮。点按钮弹确认框（关闭为危险色，写明影响、配置与密钥保留、服务重启约半分钟且期间划转与 ADL 暂停），确认后一次只提交一个模块。只在服务有导入助手目录时显示（`/api/status` 带 `modules`）。

- 请求：`POST /api/import`，`{ "action": "modules", "modules": { "<键>": true|false } }`。`modules` 只接受上表的键与布尔值，不能与导入内容（配对、账户、`monitor` 等）混用，也不能用于其它 `action`。
- 结果：与导入相同的 `GET /api/import` 轮询（`running` → `restarting` → `done` / `failed`），多一个 `modules` 字段（改后的各模块状态）。服务重启期间的 401 / 断线照导入面板的做法继续等（`web/src/import-request.ts`，两个面板共用）。
- 请求体、确认文案、影响说明在不依赖 DOM 的 `web/src/module-switch-form.ts`。

## 4 受理前的拦截（服务进程）

服务在把请求交给助手之前调用 `guardModuleSwitch`（`src/service/module-guard.ts`）。执行账户、期权、CrossEx 和 Ondo 在运行清单中提供各自的忙碌检查。开关所用的键、默认值和顺序由 [固定配置清单](../src/service/module-config.ts) 提供，导入助手通过同一清单校验交接请求。服务只在关闭当前开启的模块时检查忙碌状态。

| 模块 | 不能关闭的情形 |
| --- | --- |
| 执行账户 | 执行器有未结束的任务；有待人工处理、还占着合约锁的任务（确认处理的入口在这些页面上，关闭后就没有了）；原油 / 海力士实盘规则仍启用，或已停用但留有持仓、待核对的任务、处于待人工核对（L205）；自动规则库读不出；主库里有未结束的原生跨所套利规则（不区分场所，只用 Var 的规则也算） |
| 期权 | 引擎报告有进行中的任务、委托或 RFQ；定时开仓仍开着；引擎还没启动成功（后台重试中，上次运行留下的任务与委托无法确认） |
| CrossEx | `live.updateStatus()` 报告忙（活动或待核实的委托、在途请求）；运行时还没启动成功（它会因结果未知的委托拒绝启动，没启动不等于空闲） |
| Ondo | 实盘挂单会话在运行；上次会话的撤单与成交核对没完成 |

- 拒绝时回 409 `module_busy`，消息列出每条原因；探测本身抛错按「无法确认」处理，同样拒绝。期权或 CrossEx 一直起不来又要停用时，用第 2 节的备选方式手工编辑。
- 未配置的模块回 409 `module_absent`，不生成请求文件。
- 行情监控、资产账本、快讯、Var 标的筛选没有会留下在途资金操作的状态，不拦截；影响写在确认框里。
- 这是一次性检查：从受理到服务停止之间新发起的操作，由服务正常的停止流程处理（与导入、在线更新引起的重启相同）。重启期间配对的划转与 ADL 暂停，同导入。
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

- `test/module-switch.test.ts`（7 项）：配置解析与 `activeConfig`；开关计划（顺序、空列表删键、默认开启的两项、不改入参、未配置拒绝）；请求校验；助手的成功、无变化、未配置、启动失败后恢复并再重启、配置检查失败后恢复、重启时被中断后用助手自己写的撤销记录恢复（密钥文件不变、应答为模块开关）；受理前拦截（原因合并、探测抛错、未配置、不该探测的情形）；待人工处理且占着合约锁的任务计数；页面每行的请求被服务端接受、确认文案。
- `test/service.test.ts`：`/api/status` 带 `modules`，未配置模块 409 且不生成请求文件。
- 浏览器：`pnpm build:web; node scripts/dev-settings.ts [--port 4736]`（替身助手：配置在内存里，CrossEx 恒为忙，阶段 1 秒与 3 秒后推进），打开 `#/settings`。v0.155.0 在无头浏览器 1280 与 390 宽度验证：八行状态与按钮正确；关闭 CrossEx 确认后显示「现在不能关闭，请先处理完再试。CrossEx：仍有活动或待核实委托」且状态不变；开启资产账本经「已写入配置…正在重启服务」到「已开启资产账本，服务已重启」，行变为已开启；关闭快讯后行变为已关闭；两种宽度整页都没有横向溢出（表格不需要横向滚动），没有页面错误。设置页在工作台没有对应页面，未做并排对比。
- 只能在 Linux 上验证的：root 助手以服务账户身份检查配置、systemd 下的重启与恢复，由 CI 的单元测试与真实 systemd 验收覆盖导入助手的同一条路径；模块开关请求本身没有单独的 systemd 场景；撤销记录写入失败、恢复原配置本身失败两条路径没有单独的测试（与导入共用 `replaceOne` 与留给 `--recover` 的处理）。
