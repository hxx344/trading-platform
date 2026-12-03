# 行情监控与资产账本：从工作台导入面板启用（方案）

2026-11-13 用户决定：模块的启用与数据迁移一律做进设置页「从工作台导入」面板（及对应的命令行），不要求用户手改 `config.json`。本文是行情监控（[monitor.md](monitor.md)）与资产账本（[asset.md](asset.md)）接入面板的方案，接法照期权账户（[options.md](options.md) §3「导入」）。以后的新模块照本文做。导入之后的开启与关闭在设置页「模块开关」面板，见 [module-switch.md](module-switch.md)。

- 状态：已实施，随 v0.15.0 发布；审查记录 [reviews/2026-11-14-module-import.md](reviews/2026-11-14-module-import.md)。
- 等级：R3（root 导入助手、配置写入、服务重启、往数据目录写库）。
- 回滚版本：v0.12.0（`sudo bash install.sh --version v0.12.0`）。本批不改配置格式（`monitor`、`asset` 两段与 v0.12.0 相同）、不改 `asset.sqlite` 结构，回退后已写入的配置与账本 v0.12.0 照常读取，无需先删字段。
- 影响面：`src/service/import-workbench.ts`（计划与命令行，新增 `filesUnchanged` 判断配置是否有变化）、新增 `src/service/import-modules.ts`（两个模块的读取与计划）、`src/service/import-channel.ts`（页面请求字段与用户名规则 `ASSET_OWNER`，服务进程只加载这个轻量文件）、`src/service/import-helper.ts`（导入顺序）、`src/asset/import.ts`（拆成读 / 校验 / 写三步，规则不变）、新增 `src/asset/import-writer.ts`（以数据目录属主身份运行的写账本子进程）、`deploy/install.sh`（`--monitor`、`--asset`、`--asset-owner`）、`web/src/ImportPanel.tsx` 与新增 `web/src/import-form.ts`、资产页空状态、文档。划转、ADL、原油、期权逻辑不变。

## 1 工作台里的位置（依据）

本次读取边界调整定为 R3，覆盖页面预览、页面导入、命令行和写资产账本时的来源复读。导入账户固定取自管理员指定的工作台数据根目录，子目录及普通文件须属于同一账户。读取失败时，助手沿用各模块的拒绝或部分预览语义。配置格式、SQLite 结构和交易任务均无需迁移，可回滚到 v0.106.0；回滚后应暂停从不可信工作台导入，直至再次升级。

导入会拒绝其他账户能遍历并改写的目录或文件。专属的 `0700` 数据目录内仍可读取工作台的 `0664` 文件。来源文件和 SQLite 的 WAL、SHM、回滚日志均须为单链接普通文件。

- 工作台每个内置模块的数据目录是 `<DATA_DIR>/modules/<模块>`（工作台 `server/modules/runtime.mjs` 第 131 行 `moduleData = path.join(dataDir, 'modules', id)`）。`DATA_DIR` 的取法与配对、原油、期权导入相同：`--workbench-data`，否则工作台环境文件 `/etc/project-aggregation.env` 的 `DATA_DIR`，否则 `/var/lib/project-aggregation`。
- 资产账本：`<DATA_DIR>/modules/asset/ledger.sqlite`（工作台 `server/recovery/data-catalog.mjs` 第 43 行；`server/modules/asset.mjs` 把 `ASSET_DATA_DIR` 设为模块数据目录，`modules/asset/lib/sqlite.ts` 第 98 行在其中打开 `ledger.sqlite`，WAL 模式）。
- 行情监控：模块数据在 `<DATA_DIR>/modules/monitor/`（`market.sqlite`、`perpetual/market.sqlite`，data-catalog.mjs 第 41–42 行）。Anthropic 股数设置只存在浏览器 localStorage 的 `workbench:anthropic-shares:v1`（工作台 `src/trading-preferences.ts` 第 8 行），由工作台主页面经桥接能力 `anthropic-shares` 交给 Monitor 页面，服务器上没有保存。所以导入时一律用默认股数（流通 13.116、完全稀释 17.68 十亿股），预览里写明；要改股数仍在 `config.json` 的 `monitor.anthropic.shares` 改（这是调参，不是启用）。

## 2 预览

页面「读取工作台」与命令行用同一套读取与计划（`previewImport` / `planImport`），在配对、原油执行账户、期权账户之外再列两项：

**行情监控**

- 本服务是否已启用（`config.json` 有没有 `monitor`）；已启用时显示现有股数，不改动。
- 工作台有没有 Monitor 模块（`<DATA_DIR>/modules/monitor` 是否存在），只作说明，不影响能否启用（公开行情不依赖工作台）。
- 股数：默认值，并说明工作台的股数设置只存在浏览器里、未带过来。
- 说明：不需要密钥；启用后服务器每 10 秒读报价、每 60 秒读 K 线，访问 Binance、Hyperliquid、Lighter RH 的公开行情接口。

**资产账本**

- 本服务是否已启用 `asset`；`asset.sqlite` 里已有导入时，上次导入的时刻、来源用户与条数（以服务账户只读打开 `asset.sqlite` 读 `import-info`；读不到时写原因）。
- 工作台 `ledger.sqlite` 的路径与状态，不能读取时逐项写原因：库不存在；不是普通文件（符号链接等）；文件或目录属主与工作台不符；打不开或不是工作台资产库（缺表）；没有任何用户有账本（没有 `source-ledger` 设置）。
- 有账本的每个用户（`settings` 里有 `source-ledger` 的 owner，最多列 20 个）：资产条数、快照条数、最近的日快照日期，以及按 `importLedger` 的全部校验跑一遍后能否导入、不能时的原因（凭据字段、格式无效、缺起始快照等，原因只写字段名不带内容）；用户名不符合页面规则（见 §4）的标为不能从页面导入。
- 读取方式同 ASTER 库：root 在子进程里以工作台数据目录属主的身份、空环境只读打开，正常加锁，只把行以 JSON 传回；校验在助手进程里做。SQLite 读取时可能新建的 `-wal`/`-shm` 归工作台账户。

## 3 导入

root 导入助手与命令行导入沿用同一密钥文件边界。导入时只会改写配置目录中的独立普通文件，自定义密钥、恢复记录和系统配置的归属要求见 [安装权限与失败恢复](update.md#安装权限与失败恢复)。页面导入恢复前也会重新验证密钥目标。

页面导入由执行面提交 `request.json` 并读取 `result.json`，root 助手负责认领和回执写入。双方共用请求校验、4 KiB/256 KiB 上限及回执的有界读取。已有请求和回执可以跨包读取，认领、属主检查与 `--recover` 沿用原流程。[共享交接](../src/service/import-handoff.ts) · [助手读写](../src/service/import-helper-channel.ts)

`/api/import` 在执行面完成会话和写入检查后解析正文，分离部署的控制面按原样转发。设置页的在线更新在执行面完成同类授权后交给控制面处理。[设置页 API](../src/http-settings.ts)

面板新增两个默认不勾选的选项「启用行情监控」「导入资产账本」（多个用户时在用户表里选一个，只有一个可导入的用户时自动选中）。只勾这两项、不选任何配对也可以。只重新导入资产账本时按钮显示「导入所选」，否则仍是「导入所选并重启服务」。

- **行情监控**：`config.json` 没有 `monitor` 时写入 `"monitor": { "anthropic": {} }`（默认股数）；已有时原样保留，不覆盖用户改过的股数，该项显示“已启用，保留现有设置”。（v0.20.0 起写入所有已接入的市场，v0.21.0 起为 `{ "anthropic": {}, "oil": {}, "hynix": {} }`，已有配置缺市场时只补缺的，规则见 [monitor.md](monitor.md) 的 M-2a 实施记录。）
- **资产账本**：`config.json` 没有 `asset` 时写入 `"asset": {}`；已有时保留。账本按 `src/asset/import.ts` 的规则（只读打开来源库、写入前全部读出并校验、凭据表不读、设置白名单、钱包地址与密钥尾号去掉、一个事务整体替换）写入数据目录的 `asset.sqlite`。已启用 `asset` 时再勾选等于“重新导入最新账本”。
- **交易所连接（v0.19.0）**：预览在每个用户后列出其工作台连接名（如 `binance`、`aster:<账号编号>`），不含内容；工作台资产模块 `config.json` 缺失或没有有效 `credentialKey` 时预览写明“只导入账本”。写入时另起一个子进程，以工作台数据目录属主身份、空环境读出该用户的 `connections` 并用工作台密钥解密（AES-GCM，附加数据 `<用户>:<连接名>`），输出直接接到写入子进程的标准输入，助手进程本身不经手明文；写入子进程用本服务密钥（数据目录 `asset-credential.key`，第一次需要时生成，600）重新加密，与账本在同一事务里整体替换 `connections`。解不开的单个连接、账本里没有对应 Aster 账号的 `aster:<id>` 连接按名字列在结果里跳过；写入时重做预览的来源目录链、SQLite 文件及其伴随文件的属主检查，命中时只导入账本；密钥缺失或连接表读不出时只导入账本、不导入连接，并在结果里写明。命令行 `src/asset/import.ts` 不带连接，导入后已保存的连接清空，需要在页面重新连接。
- `importLedger` 拆成三步，规则与报错不变：`readLedgerRows`（读来源库）、`prepareLedger`（校验与清洗，另对传回的行补做类型与设置白名单检查）、`writeLedger`（整体替换）；`importLedger` 仍是三步连用，命令行 `src/asset/import.ts` 不变。
- **身份与属主**：导入助手以 root 运行（`trading-platform-import.service`，`UMask=0077`）。数据目录 `/var/lib/trading-platform` 归服务账户、700，root 不在服务账户可写的目录里直接写文件（服务账户可以事先放符号链接），所以 `asset.sqlite` 由助手起的子进程（`src/asset/import-writer.ts write`，账本行经标准输入以 JSON 传入，`umask 077`）以数据目录属主（服务账户）的身份、空环境写入，与 `checkAsService` 以服务账户跑配置检查相同；新建的 `asset.sqlite` 及 `-wal`/`-shm` 归服务账户、600，服务照常只读打开。已有的 `asset.sqlite`（及 `-wal`/`-shm`/`-journal`）若归别的账户（例如曾以 root 手工导入）或不是普通文件，写入失败、不改动，提示改回属主后重试。命令行 `install.sh --import-workbench --asset` 同样以服务账户写入。上次导入信息也以服务账户读取，root 不打开数据目录里的库。

**顺序与失败行为**

1. 读工作台、读本服务配置、计划（纯计算）。任何一步失败：什么都不写。
2. 选了资产账本且计划可导入：先写 `asset.sqlite`。失败（校验不过、库被占用、属主不对、子进程超时 60 秒）：配置与已有 `asset.sqlite` 都不变，整次请求失败（同时选的配对、原油、期权、行情监控也不导入），提示原因，可重试。
3. 配置没有变化（`filesUnchanged`：只是重新导入账本，`asset` 已启用、其余都没选或已存在）：不写配置、不重启服务，结果为完成；页面下次读取就是新账本（服务读 `asset.sqlite` 不需要重启）。
4. 配置有变化：沿用现有流程——撤销记录 → 写配置与密钥 → 以服务账户 `--check-config` → 重启 → 健康检查；检查或启动失败时逐字节恢复导入前的配置并再次重启。此时第 2 步已写入的账本保留：若导入前没有启用 `asset`，服务不读它，等于没导入；若已启用，服务读到的是最新账本，与单独运行 `src/asset/import.ts` 的效果相同。结果消息写明“资产账本已写入、配置已恢复”，重新勾选导入即可（账本整体替换，重复执行结果相同）。
5. 助手中途被终止：配置按撤销记录处理（与现在相同）；账本要么整体写入、要么未写入（单个事务）。

选这个顺序的原因：账本的失败情形最多（校验、属主、锁），放在最前面失败时什么都没改；账本写入后无论配置成败都是一致、可用、可重试的状态。反过来先改配置再写账本，账本失败时要么回退一次已重启生效的配置（再重启一次），要么留下“已启用但未导入”的资产页。

**输出**：结果与日志只有用户名、条数、日期、文件路径与原因；不含凭据、钱包地址、账本内容。

**告警档位与机器人（M-3b，v0.30.0）**：勾选「同时导入告警档位与机器人」时，读工作台 `modules/monitor` 的三个告警文件，档位在账本之后、配置之前写入 `monitor.sqlite` 的待应用键，机器人写入 `secrets.json` 的 `feishuMonitor`；只换档位时不重启。规则、顺序与回滚见 [monitor.md](monitor.md) 的 M-3b。

**Var token（M-3d-2，v0.34.0）**：勾选「同时导入 Var token」时，读工作台 `modules/monitor/variational-session.json`（只读取权限为 600、16 KiB 以内的普通文件，只校验格式与到期，不联网），在档位之后、配置之前由写入子进程写本服务的 `monitor-variational-session.json`；本服务的 token 是同一个或到期不早于工作台的时保留本服务的。只写 token 时不改配置、不重启，运行中的行情监控下一次读取即换上。规则与回滚见 [monitor.md](monitor.md) 的 M-3d-2。

**持仓记录（M-5e2，v0.45.0）**：勾选「同时导入持仓记录」时，读工作台 `modules/monitor/perpetual/paper-positions.json`（1 MB 以内的普通文件，按工作台规则校验），在 Var token 之后、配置之前由写入子进程写待载入文件 `perpetual-paper-positions.import.json`；本服务的持仓文件只由服务进程在载入时写。按记录编号合并，已有的跳过，合并后超过 20 个活动或 100 个已结束时整批不导入。只写持仓记录时不改配置、不重启。规则、载入与回滚见 [monitor.md](monitor.md) 的 M-5e2。

**合约价差（M-4a v0.36.0，M-4b v0.37.0）**：M-4a 时 `monitor.perpetual` 不由导入补上；M-4b 起随页面一起加入：补上缺的市场时一并补上 `perpetual: {}`（不带设置），预览写“合约价差（11 家交易所永续合约的公开盘口，常驻约 20 条 WebSocket，报价只在内存，不写数据库）”。已有配置里写了它时原样保留。不想要时在监控页关掉“运行监控”开关即可停掉全部连接。回滚到 v0.36.0 时多出的 `perpetual: {}` 被那一版接受（M-4a 已认这个键），不用改配置。

## 4 页面请求

`POST /api/import` 的导入请求新增以下字段，逐项严格校验（与 `oil`、`options` 同一写法，`exactKeys` 拒绝未知字段）：

- `monitor`：只能是 `true`。
- `monitorAlerts`（v0.30.0）：只能是 `true`，且须和 `monitor: true` 一起发；预览总是带上告警一项。
- `monitorVariational`（v0.34.0）：只能是 `true`，且须和 `monitor: true` 一起发；预览总是带上 Var token 一项（只有到期时间与原因，不含 token）。
- `monitorPaper`（v0.45.0）：只能是 `true`，且须和 `monitor: true` 一起发；预览总是带上持仓记录一项（计数与原因）。
- `asset`：只能是 `true`；须同时带 `assetOwner`。
- `assetOwner`：只在 `asset` 为 `true` 时允许；字符串，1–64 个字符，只允许字母、数字和 `.`、`_`、`@`、`-`，首字符须是字母或数字。助手另外核对它在工作台账本的用户列表里。
- 预览请求不能带以上字段。请求文件仍限 4 KiB。页面不能指定任何文件路径：来源库路径由助手按工作台数据目录推出，目标是服务的数据目录。

## 5 命令行

```
sudo bash install.sh --import-workbench --monitor --asset [--asset-owner <用户>]
```

- 可与 `--pairs`、`--oil`、`--options` 同用；只带 `--monitor` / `--asset` 时不导入配对。
- `--asset` 不带 `--asset-owner` 时，工作台账本只有一个用户就用它，多个用户时报错并列出用户名；`--asset-owner` 须和 `--asset` 一起用，用户名规则同页面。
- 导入器新增 `--monitor`、`--asset`、`--asset-owner`、`--data-dir`（安装脚本传入本服务数据目录）。账本先写、再写配置；之后安装脚本照旧检查配置、重启，失败时恢复导入前的配置（账本保留，同 §3 第 4 步）。
- 旧版本包不支持时安装脚本报“版本 … 不支持 --monitor / --asset”。
- `--monitor-alerts`（v0.30.0）、`--monitor-variational`（v0.34.0）同时启用行情监控，并分别导入告警与 Var token；两者都需要 `--data-dir`，可同用。
- `--monitor-paper`（v0.45.0）同时启用行情监控并导入持仓记录，需要 `--data-dir`，可与上面两项同用。

链上折价套利共用「行情监控」导入项的 `monitor.perpetual`。已配置合约价差的服务升级后自动出现「链上 → 链上折价套利」入口。新安装可在设置页勾选行情监控，或使用 `sudo bash install.sh --import-workbench --monitor`。查询不产生服务端持仓或历史记录。

## 6 备选方式（保留）

- 手写 `config.json` 的 `monitor` / `asset` 段后执行 `sudo bash install.sh`。
- 单独运行 `sudo -u trading-platform node /opt/trading-platform/current/src/asset/import.ts --from <工作台数据目录>/modules/asset/ledger.sqlite --owner <用户> --data-dir /var/lib/trading-platform`。

## 7 测试

实际用例：`test/import-modules.test.ts`（8 项）、`test/import-form.test.ts`（3 项）、`deploy/test-install.sh` 新增 7 项检查。

- 单元：预览各状态（未启用 / 已启用、工作台有无 Monitor、账本不存在 / 不是普通文件 / 打不开 / 没有用户 / 多用户 / 某用户校验不过 / 用户名不合规、上次导入信息）；请求校验（布尔、用户名长度与字符集、缺 `assetOwner`、预览带新字段）；只勾这两项；已有 `monitor` / `asset` 不被覆盖；重新导入不重启；账本写入失败时配置与 `asset.sqlite` 都不变；配置检查失败时配置恢复、账本保留并在消息中说明；多用户选择；导入器命令行参数；页面表单转换（`web/src/import-form.ts`）。
- 安装测试（`deploy/test-install.sh`，Linux CI）：`--import-workbench --monitor --asset` 导入并通过配置检查、重复执行保留设置并重新导入账本、`--asset-owner` / `--monitor` / `--asset` 须和 `--import-workbench` 一起用。
- 只能在 Linux 服务器上验证：root 以工作台数据目录属主身份读库、以服务账户身份写 `asset.sqlite`（属主与权限）、systemd 下的重启与恢复。

## 8 回滚

`sudo bash install.sh --version v0.12.0`。配置格式与库结构都没变，`monitor`、`asset` 两段与 `asset.sqlite` 回退后照常使用；v0.12.0 的面板没有这两项，回退后改用 §6 的备选方式。

## 9 CrossEx 账户

工作台 CrossEx 模块（Gate）的密钥与账户，规则见 [crossex.md](crossex.md) §3「导入」。实现：`src/service/import-crossex.ts`（读取、计划、写设置的子进程调用）与 `src/crossex/import-writer.ts`（以数据目录属主身份写 `crossex.sqlite`）。

- 读取：`<DATA_DIR>/modules/crossex/crossex.sqlite` 与 `credentials.key`，两者须为普通文件（不跟随符号链接）。root 在子进程里以库属主身份、空环境只读打开；`-journal` 拒绝，有 `-wal` 无 `-shm` 拒绝，都没有时以 `immutable=1` 打开。子进程只回传 key（base64）、`live_connection`、未结束执行数、未结束订单数、`live_cache` 挂单数、`live_owner` 到期时刻与 `settings.config`；解密在助手进程里做，失败只报固定原因。
- 计划：`config.json` 写 `crossex: { accountUid, credentialVersion, limits }`，`secrets.json` 写 `gate: { apiKey, apiSecret }`；已有 `crossex` 时整项保留，有 `gate` 无 `crossex` 时不覆盖。`limits` 取工作台 `settings.config` 与工作台默认值合并后的三项；页面设置（`entryPaused`、`slippageBps`、`cooldownSeconds`、`feeBps`、`feeSchedule`、`minNetBps`、`notionalPerLeg`、`maxOpen`、`maxTotalNotional`）经工作台 `configuration()` 校验，只在首次导入时、且本服务 `crossex.sqlite` 还没有 `config` 时写入（`INSERT OR IGNORE`）。工作台租约未过期时照常导入，结果附提示“导入后在工作台 CrossEx 设置页断开账户”。
- 顺序：同资产账本——在资产账本、告警档位、Var token 之后、配置之前写 `crossex.sqlite` 页面设置（失败则整次请求失败、配置不变，已写入的前几项保留并在失败信息里列出），再走撤销记录 → 写配置 → 检查 → 重启。设置写入后配置若被恢复，服务不读它，下次导入也不覆盖。
- 页面请求：`POST /api/import` 新增 `crossex`，只能是 `true`，可单独使用，预览不能带。结果新增 `crossex`（`{ accountId, status, detail, warning? }`，`accountId` 为 UID 末四位 `***xxxx`）与 `crossexError`（读不到工作台时的原因）；预览消息加“；CrossEx 账户可以导入 / 不能导入”。
- 命令行：`sudo bash install.sh --import-workbench --crossex`（可与 `--pairs`、`--oil`、`--options`、`--monitor`、`--asset` 同用）；导入器参数 `--crossex`，须带 `--data-dir`（安装脚本传入，已带 `--asset` 时不重复）。旧版本包不支持时报“版本 … 不支持 --crossex”。
- 测试：`test/crossex-service.test.ts` 的导入部分（解密、各拒绝原因、租约提示、不覆盖、只写一次设置、页面请求、助手预览与导入）；`deploy/test-install.sh` 未加 `--crossex` 用例。

## 10 Ondo 挂单奖励

工作台 Ondo 挂单模块的设置与 API Key，规则见 [ondo.md](ondo.md) 第 8 节。实现：`src/service/import-ondo.ts`。

- 读取：`<DATA_DIR>/ondo-mm/{config.json,credentials.json,session.json}` 与 `<DATA_DIR>/credentials.key`，须为普通文件（不跟随符号链接），单个不超过 64 KB，密钥须 32 字节。以目录属主身份、空环境的子进程读出，解密在导入进程里做，失败只报固定原因。没有 `ondo-mm` 目录时照样可以启用（只观察）。
- 计划：`config.json` 写 `ondo: { initial }`（工作台设置通过校验时带上，模式一律改为观察）或 `ondo: {}`；有 Key 且工作台没有 `session.json` 时 `secrets.json` 写 `ondo: { keyId, secret }`。已有 `ondo` 时保留设置，只补缺少的 Key；`secrets.json` 已有 `ondo` 时不覆盖。
- 页面请求：`POST /api/import` 新增 `ondo`，只能是 `true`，可单独使用，预览不能带。结果新增 `ondo`（`{ keyId, status, detail, warning? }`，`keyId` 为末四位 `***xxxx`）与 `ondoError`；预览消息加“；Ondo 挂单奖励可以启用 / 不导入”。
- 命令行：`sudo bash install.sh --import-workbench --ondo`（可与其他模块同用）；导入器参数 `--ondo`，不需要 `--data-dir`。旧版本包不支持时报“版本 … 不支持 --ondo”。
- 测试：`test/ondo-service.test.ts`（解密、会话记录、符号链接与密钥长度、计划各分支、页面请求）；`deploy/test-install.sh` 第 7 部分（会话记录在时不导入 Key、移走后补入 Key、重复导入不改动）。


## 合约价差规则与筛选

在「设置 → 从工作台导入」读取预览，勾选「同时导入合约价差的机会提醒、币种屏蔽和现货充提筛选」；尚未接入时一并勾选「启用行情监控」。命令行对应 `sudo bash install.sh --import-workbench --monitor-settings`，可加 `--monitor-paper` 带入手工与模拟持仓。机器人沿用行情告警导入项或已配置的通知机器人。预览分别说明来源文件与目标是否可导入。源文件按工作台目录属主读取，服务账户向数据目录交接完整的待载入文件。行情监控运行后载入，已有设置优先。回退到 v0.102.0 会忽略新增文件。

自选组合、屏蔽组合和列设置保存在原浏览器。打开新版「行情监控 → 合约价差 → 监控工具与设置 → 迁移浏览器偏好」，按面板提示在原工作台导出，将内容粘贴后预览。目标站点已有的不同设置须勾选覆盖。服务端导入同时保留各自的提醒规则及历史，不覆盖本服务已保存或正在载入的设置。
