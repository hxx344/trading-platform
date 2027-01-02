# 只读 MCP 接入

## 只减对冲待核诊断（2027-01-02，R3）

指定 CrossEx 组合读取 `module_state` 的 `state` 时，对应批次已核首腿、只减对冲尚未入账且留有终态时，`job.genericRepair.stopReview.pendingClose` 为 true。此时对冲腿为本地已见回报及逐笔片段，不能视为已结成交。沿用原有数量、价格、时间、累计额和复核失败枚举的白名单，不返回原号、交易所编号或账户身份。涉及 `src/crossex/pepe-review.ts`、`src/read-projections.ts` 与脱敏回归。仍仅限原 portfolio 权限，不发起远程补查或触发写操作。缺少可用记录时不补造。回退版本为 `v0.439.5`。

## CrossEx 多配对组合持仓与冲突对账（2027-01-02，R3）

`portfolio` 范围的只读状态投影（`src/crossex/portfolio.ts` `readonlyState()`）与本机 MCP 组合诊断（`tools/mcp/portfolio.ts` 的 `risk_summary`、`platform_changes`）按多配对逐组归属对账：

- 存在 `portfolio.pairs` 时，逐组核验各自的 `ownedA`/`ownedB` 配比（主组为 `notional` 配比时同步检查组内 `residual` 标记并保留次组 `single_leg`/`direction`/`quantity` 失衡），再汇总各组归属量与顶层 `ownedBySymbol` 精确比对，仅在存在真实未归属残余仓位时上报 `nonTargetPosition`，不再把已配平的兄弟组合或共享合约合计量误报为非目标仓位或数量失衡。
- `readonlyState()` 聚合非主组的 `leverageBlocked` 与 `rebalance.pending`，且在多组同时存在待核调仓时优先暴露 `conflict: true` 的冲突记录；MCP 同步将 `rebalance.pending.conflict` 及次组 `review`/`pending` 纳入风险告警。保持纯本地只读与既有打码边界，不触发外网请求、不建表；回滚至 `v0.439.3` 无需迁移配置或账本（见 [CrossEx](crossex.md#跨所执行多配对保证金与调仓风控收口2027-01-02r3) 与 [审查记录](reviews/2027-01-02-crossex-native-audit.md)）。

## CrossEx 带仓停止诊断（2027-01-02，R3）

在原有 portfolio 范围的 `module_state({"module":"crossex","view":"state","pair":"BINANCE_FUTURE_1000PEPE_USDT:LONG|OKX_FUTURE_PEPE_USDT:SHORT|qty:1000"})` 查看当前组的 `job.genericRepair.stopReview`。只有明确指定组合、仍在原绑定及批次且有对应两腿执行记录的通用待核任务才提供此诊断。MAGMA 示例的组合键为 `BYBIT_FUTURE_MAGMA_USDT:LONG|BINANCE_FUTURE_MAGMA_USDT:SHORT|qty:1`。未指定组合的全户汇总不拼接诊断。沿用现有接口与授权，MCP 读取不向交易所发请求，不建表、不写库、不触发复核。

- 旧任务升级后即可查看本批两腿留存的逐笔片段、累计量价和争议标记。片段可能不完整或由多次读取补齐，只能用于诊断，不能证明交易所已完整返回。旧的通用拒绝没有批次关联，不推断失败环节。
- 本地执行记录和任务留存的同一原单都缺累计额时，`executedAmount` 显示为 `null`，不从早到回报或成交片段推算。若两份原单身份、归属或累计额不一致，则不展示本批诊断。
- 新版在用户主动核验被拒后，按本组、绑定、任务和批次记录最近一次的轮次、腿和固定失败类别。只在原拒绝记录已落盘后写独立诊断。记录失败不影响拒绝、重放、争议落盘或交易账本版本。缺证、存储不可用、换批或换绑时不将旧结果解释为当前失败。
- 影响 src/crossex 的人工复核、客户端读取分类、命令拒绝、账本和按组只读投影，src/read-projections.ts、tools/mcp/readonly.ts 与对应回归。只导出固定枚举、计数和业务数值。禁止输出客户号、订单号、成交号、仓号、请求号、账户身份、绑定摘要、凭据和原始报文。
- 本次扩展实际场所与旧冲突诊断，保留原有过滤、权限和数量上限。人工核验与回滚 v0.438.3 见[合约成交精度与争议批次保仓停止](crossex.md#合约成交精度与争议批次保仓停止2027-01-02r3)。

### 读懂 stopReview

| 字段 | 含义 |
| --- | --- |
| `localCandidate` / `confirmedConflict` | 前者表示本地记录满足进入人工复核的条件，不保证能停止。后者表示曾记录冲突，旧记录可能缺少来源。只有双读复算通过的精度争议可人工保仓停止。 |
| `progressCount` / `progress` | 每条腿的本地中间回报条数与最多 8 条样本。`filled` 为该时点的累计量，不能把多条进度相加。`average` 是该累计量的原均价，`executedAmount` 是独立回报的分段累计额，缺失为 null。`amountConflict` 为 true 表示这一段已记下坏值或异额，整批已确认冲突但未定位到这一段时为 null，其余为 false。保留的原金额不能证明已核实。只读查看不会启动复核。 |
| `maker` / `hedge` | 分别为首腿及对冲腿，`venue` 为本腿实际场所。数量用各腿自身单位，价格与累计额按本腿计价币计算，时间用 Unix 毫秒。`truncatedPlaces` 是能从满成金额复现的截短位数。 |
| `retained` | 留存的成交片段总数为 `count`，最多展示 8 条。`knownQty` 只加有数量的片段，`knownAmount` 只加同时有数量和价格的片段。凑齐满成量且每笔都有价格时才给出金额比较 `fullAmountMatches`，缺证为 `null`。 |
| `lastFailure` | 同批最近**成功记录**的失败，旧版无记录为 `null`。核对 `at` 与实际操作时间，若附表写入失败，可能仍是更早的操作。先看 `round`、`leg`、`check` 和 `detail`，`both` 表示整批检查。 |
| `lastFailure.rows` / `reportedTotal` / `matched` | 分别为返回页行数、分页头声明的总数和失败前已匹配的原单逐笔数。逐笔汇总完成才有 `matchedQty` 与 `matchedAmount`。原单更新时间差 `timeDeltaMs` 为本次查单时间戳减去本地记录值。缺失值不作零处理。 |

## CrossEx 自动复查诊断（2026-12-30，R3）

普通 Maker 分批开仓的 `job.makerStats.assetChecks` 从升级后累计，仅在原单结算时保存本次观察。只读端只返回以下正整数，次数按通知或补读计，不等于零撤单数。旧记录无该项。沿用 portfolio 范围，仅在本地读取，不返回资产原文、账户或订单身份。执行边界、回退及测试范围见[成交复核和挂单保护](crossex.md#pepe-市价成交复核与普通-maker-资产通知2026-12-31r3)。

| 字段 | 含义 |
| --- | --- |
| `echo` | 额外识别的多币账户例行通知 |
| `refreshed`、`failed` | 缺可用余额后的原地复核通过、未通过或中断 |
| `unverified` | 资产快照不适用已挂单复核 |
| `usdt`、`other` | 需撤查的 USDT 或其他资产通知 |

普通 Maker 分批开仓在现有只读状态的 `job.makerStats` 中给出采集起始毫秒时间 `since`、已核首腿 `settled`、有成交首腿 `withFill`、零成交撤单 `zeroCancelled`、相邻同价零撤对数 `samePrice` 和按首个本地撤查原因统计的 `zeroReasons`。最近委托和本地历史委托均可附 `makerCancel`。原因只输出固定枚举，计数只接受非负安全整数。旧记录不回填，不增加身份或凭据字段。定义与回滚见[分批开仓](crossex.md#分批开仓保留排位与零成交撤单原因2026-12-30r3)。

- 在现有 portfolio 范围的 module_state，module=crossex、view=state 里提供选中组合的近期委托与推送复查、补差拦截原因、次数和对冲方式。沿用本地账本，不请求交易所。
- 修改 src/read-projections.ts、相关只读脱敏和工具说明、CrossEx 记录点与单测。按白名单投影，原因与结果都按诊断信息脱敏，不输出交易原号、原始身份和凭据，旧记录缺少的字段不推断。
- 失败不扩大权限、不透出原文、不代替任务状态；回滚到 v0.428.0 后忽略新增诊断字段。无新增令牌、写接口、历史回填或外网访问。

查询示例：`module_state({"module":"crossex","view":"state","pair":"BINANCE_FUTURE_1000PEPE_USDT:LONG|OKX_FUTURE_PEPE_USDT:SHORT|qty:1000"})`。`job.pushChecks` 按最近一次复查时间倒序，最多 20 项。同一原因合并，`at` 为最近一次毫秒时间，`count` 为累计次数，`reason` 和 `resultMessage` 为脱敏说明。补差保护价内深度不足时可附最近一次 `depth`，包含合约、买卖方向、盘口时间、对手一档、保护价、委托量、可成交量与最低可成交量，数量都使用该合约原单位。它是历史决策快照，不代表当前行情。`genericRepair.pendingChecks` 为本单复查轮数，`residualChecks` 为当前残差复查轮数，区别于任务的累计恢复与只减次数。

## 执行器诊断变更范围（2026-12-25，R3）

- 通过本机 `runtime_metrics` 按页读取执行器最近的分钟样本，便于区分启动、堆内与堆外增长。只允许 `system` 权限或页面会话读取独立的数值投影。完整指标历史、账户、任务、日志、库名和进程标识不在这个接口中。
- 涉及 `tools/mcp/readonly.ts`、`src/{read-token,http-operations,runtime,http}.ts`、`src/service/{main,obs-wiring,runtime-samples}.ts`、状态页和对应测试。后台循环的在途数只在页面会话返回。保留原鉴权、预算、白名单校验和交易行为。
- 指标未采集或过期时明确标注，重启后重新积累，读请求不触发外部查询。旧版不支持时保留原有 `host_status`。回退服务及本机工具至 v0.381.1 即可，无需改数据库或配置。
- 本次不提供堆转储、任意路径查询、控制进程或强制 GC 的能力。不修改安装单元、订单恢复与交易限额。

### 采样工具的读法

本机 MCP 桥和服务均需包含这次更新。原有 `system` 令牌可继续使用。先调用 `runtime_metrics`，再把返回的 `nextBefore` 作为 `before`（毫秒）向前翻页，遇到 `null` 停止。每页最多 90 点，按时间升序。本次运行最多保留 1440 个点，重启或采样时钟回拨后重新开始。`stale` 表示本次运行没有样本、最新样本在未来或距今超过两个采样周期。

- 每分钟一次。RSS 覆盖整个进程，堆、老生代与外部内存统计取自主线程。`arrayBuffersBytes` 已计入 `externalBytes`，雷达数值列的 `radarArrayBytes` 也已包含在缓冲区统计里。切勿相加估算总内存。
- `radarSymbols` 和 `radarPoints` 分别为全市场雷达缓存的币种数与分钟桶数。`fundingSeries` 是资金费单腿序列数。`fundingHydrating` 为 1 时还在恢复，0 表示当前没有恢复作业。未启用对应模块时均为 `null`。观测不会触发预热、拉取行情或计算交易机会。
- 只读路由为 `GET /api/metrics/runtime`，只接受一个可选的 `before` 正安全整数。原始 `/api/metrics/history` 仍只允许页面会话访问。线上诊断使用只读 MCP，工具缺失时先补工具，不接管用户电脑或浏览器。

2026-11-19 起草，同日用户确认第 6 节各项，并在 v0.69.0 实施。实际做法与原方案的差异写在第 7 节。R3：涉及鉴权，新增一种凭据。工作台有用途相近的「Agent 数据接口」（`docs/agent-feed.md`，`/api/agent/v1/catalog` 与 `snapshot`），本期没有照搬，两者的差异与补齐方案见第 8 节。回退版本为 v0.68.1。

本期只做“只读”：让 Claude Code 等 MCP 客户端用一枚只读令牌读取平台的运行状态、日志和各模块的记录，用于排查问题和回答查询。写操作（下单、平仓、划转、启停、改设置）一律不开放；告警解读、拟定改动、暂停与撤单留待后续各期另写方案。

## 1 变更前对齐（R3 四项）

**要改变的用户可见行为**

- 设置页「系统」工作区新增「只读接口令牌」面板，可以生成、查看状态、吊销令牌。
- 令牌明文只在生成时显示一次。面板显示令牌编号、生成时间、到期时间、最近一次使用和近 24 小时的请求数。
- 到期前 7 天起，面板和侧栏「设置」入口下显示到期提醒；配置了飞书机器人时，在到期前 7 天和前 1 天各发一条提醒。
- 仓库新增一个 MCP 服务端脚本（第 4 节）。它运行在客户端所在的机器上，不随发布包安装到服务器。
- 不生成令牌时，平台的行为与 v0.68.1 完全相同。

**影响面**

- `src/http.ts`（执行进程）在现有会话校验之前增加一个令牌分支。
- `src/control/main.ts` 的转发头白名单需要放行 `Authorization`。
- 数据目录新增 `read-token.json`，归服务账户所有，权限 600，只保存摘要。
- 令牌请求的应答经过一层打码（第 3.2 节），页面会话的应答不受影响。
- 飞书发件箱新增令牌到期提醒。
- 现有会话 cookie、`access-url`、登录密码、CSRF 标记的逻辑都不改。

**失败时会怎样、怎么回退**

- 令牌校验写错时，最坏结果是持有令牌的人读到白名单以外的内容，或者执行写操作。因此“令牌请求只能是白名单里的 GET”必须作为独立的第一道判断，并用测试逐条锁住（第 5 节）。
- 打码漏掉某个字段时，该账户标识会经 MCP 客户端发到模型接口。打码按值和按字段名两路做，并用替身数据逐个接口测试；发现遗漏就补进字段表，并更换令牌，让旧别名失效。
- 令牌泄露时，对方能读到白名单内、这枚令牌范围内的全部数据（v0.85.0 起分范围，第 8.4 节），但改不了任何东西。在页面上吊销后立即失效；页面不可用时，删除 `read-token.json` 再重启服务也能吊销。
- 回退到 v0.68.1：旧版本不认 `Authorization` 头，令牌请求一律得到 401。`read-token.json` 留在数据目录也没有影响，可以手动删除。不涉及配置或数据库迁移。

**本期不做、需要单独登记的事项**

- 任何写操作，包括“只降低风险”的暂停和撤单。
- 多枚令牌，以及按模块或按接口细分的权限。本期只有一枚，权限范围固定为白名单。
- 实时推送（SSE）和会触发交易所请求的读取。
- 由服务器常驻助手自动调用模型，例如飞书告警解读。

## 2 令牌

- **格式**：`tpr_` 加上 32 字节随机数的 base64url 编码。
- **存储**：`read-token.json` 记录编号、SHA-256 摘要、打码密钥（第 3.2 节）、生成时间、到期时间和最近一次使用时间，不保存明文。令牌是高熵随机值，摘要不需要慢哈希。比较时对两个摘要做 `timingSafeEqual`。
- **有效期**：固定 90 天，到期后按吊销处理，需要重新生成。到期提醒见第 1 节。
- **生成**：由页面经已登录的会话发起（POST，带 `x-pa-executor` 头）。v0.85.0 起可以并存最多 8 枚，生成时填名称、选范围，生成新的不影响已有的（第 8.4 节）；之前只有一枚，重新生成会替换原令牌。
- **吊销**：页面上逐枚吊销；删除 `read-token.json` 吊销全部，下一次请求起生效，不用重启（v0.85.0 起）。`install.sh --set-password` 改登录密码时同样删除这个文件。
- **令牌本身不能用来生成、吊销或续期令牌**：这三个操作只接受页面会话。

## 3 平台侧校验

位置：执行进程 `src/http.ts`。请求带有 `Authorization: Bearer tpr_…` 时，在读 cookie 之前进入令牌分支，按顺序判断：

无效令牌请求（含同时携带 Cookie）计入来源与全局失败次数。IPv6 按 /64 计数。达到全局限额后，仅拒绝无效请求并暂停记录其日志。只读日志中的 URL、Variational 会话及客户端地址会隐藏。

1. **Host 检查**：与现有一样防 DNS 重绑定，不放宽。
2. **令牌有效**：摘要相符且未到期，否则返回 401。错误次数沿用 `LoginThrottle` 的思路按进程计数，连续失败后暂时锁定。
3. **方法与路径**：方法必须是 GET，路径必须精确命中第 3.1 节的白名单，否则一律返回 403 `read_only`。页面、静态资源、`/login` 都不在白名单里，令牌也永远换不到 cookie。
4. **同时带 cookie 的请求**：直接拒绝，避免两种身份混用后的判断歧义。
5. **范围**（v0.85.0 起）：路径在白名单里、但不在这枚令牌的范围内时返回 403 `token_scope`，应答写明缺的范围（第 8.4 节）。
6. **限额**：每枚令牌每分钟最多 30 次请求，同时最多 2 个请求在处理；v0.85.0 起另有全部令牌合计同时 4 个的上限（第 10 节起调整为每分钟 120 次、单令牌 4 并发、全局 8 并发，并支持弱 `ETag`/`304`）。应答超过 512 KiB 时返回 413，不截断 JSON，由调用方缩小查询范围。读取在执行进程里完成，限额是为了不挤占交易处理。v0.136.0 起，`/api/varlighter/samples`、`/ticks`、`/signals` 三个批量导出接口另记每令牌每分钟 120 次，不占常规次数；客户端接受 gzip 且应答不小于 16 KiB（第 10 节起下调至 4 KiB）时，执行进程在线程池里压缩后发出（413 仍按压缩前字节判断）。见 [dexspread.md](dexspread.md) 第 33 节与本文第 10 节。
7. **打码**：令牌请求的应答先按第 3.2 节打码再发出，原值不离开服务器。
8. **审计**：每次请求写一行服务日志（`只读令牌 <编号> GET <路径> → <状态码>，<字节> 字节，<毫秒> ms（来自 <地址>）`），令牌无效时编号写“（无效）”，不记录令牌本身。服务日志进入 `logs.sqlite`，与其他服务日志一样保留 14 天。页面面板的最近使用与近 24 小时请求数由 `read-token.json` 里按小时累计的计数给出，只计令牌校验通过的请求，最多每分钟落盘一次。

### 3.1 白名单（第一批）

收录条件：

- 只读本进程已有的内存状态或本地库，不触发交易所或第三方请求。
- 应答里没有凭据、会话或 webhook。

实施时逐个接口核对这两条，并写进测试。

| 接口 | 内容 |
| --- | --- |
| `/api/status` | 服务运行状态 |
| `/api/state` | 执行器的账户与近期任务 |
| `/api/logs`、`/api/logs/problems` | 页面日志（带 `before`、`limit` 参数） |
| `/api/oil/state`、`/api/hynix/state`、`/api/goldoil/state`、`/api/oil/pnl`、`/api/oil/rules` | 原油、海力士与金油的任务，原油的盈亏与自动规则 |
| `/api/monitor/state`、`/api/monitor/<oil\|goldoil\|hynix>/alerts` | 行情监控状态与告警记录 |
| `/api/options/state`、`/api/options/performance` | 期权状态与收益 |
| `/api/update` | 在线更新状态（只读，不含 `check`、`apply`） |

配对的 `/api/transfer-pairs/*`、`/api/adl/pairs/*`、`/api/aster/unwind/state` 与 `/api/state` 的 `transfers`、`adl`、`positions` 三个字段已随 ASTER 配对在 v0.244.0 去掉（[pair-removal.md](pair-removal.md)）。

v0.83.0 增补 Var/Lighter 的读取与样本导出、`/api/host`、行情监控报价与 EQN 快讯，见第 8.3 节。

本期排除：

- 会请求交易所的读取：`/api/monitor/<市场>/exchanges/*`，期权的 `preview`（注：期权 `market`/`rfq` 经核实为纯本地库/内存读取，已于第 10 节开放）。
- SSE：`/api/monitor/perpetual/stream`。
- 资产账本 `/api/asset/*`：初版不开放；v0.178.0 起按用户确认的「方案 A」仅开放实时持仓 `GET /api/asset/positions`（`portfolio` 范围，经白名单脱敏投影并受 TTL/并发/只读权限约束），其余 `/api/asset/*`（净值、流水、出金、历史、成交、连接等）继续 403，见第 9 节。
- Var/Lighter 的 POST（含服务器上的回测）：回测在客户端机器上跑（第 8.3 节）。
- 与凭据或导入相关：`/api/monitor/oil/exchanges/variational/session`、`/api/import`、`/api/observe`。
- 所有 POST、PUT。

白名单是 `src/read-token.ts` 的 `READ_TOKEN_ROUTES`，每条写明允许的查询参数，带其他参数的请求同样 403。测试从 `src/http.ts` 里收集全部 `/api` 路径字面量，再加上动态路径，断言表外的每个 GET 用令牌访问都得到 403。

令牌读 `/api/update` 只得到投影（`readTokenUpdateView`）：版本、检查与任务的状态和时间，不含安装输出、提示文字、发布说明和链接。拆分部署（控制进程对外）时，执行进程校验令牌后交回控制进程作答，这份应答不经过打码层，所以控制进程对带 `Authorization` 的请求同样只答投影。

### 3.2 打码

在平台侧对令牌请求的 JSON 应答统一处理，不依赖各模块自己改应答结构，MCP 客户端拿不到原值。

实现在 `src/read-redact.ts`。

**期权成交关联（2026-12-16，R3）**

- `portfolio` 令牌通过 HTTP 或 MCP 读取 `/api/options/state` 和 `/api/options/performance` 时，任务、委托、成交与收益明细中的 Bybit 订单号、关联号和成交号使用稳定别名。冲突记录中的同号也能对上。登录会话保留原值，标的、数量、金额和手续费不变。
- 仅替换上述两条接口的结构化交易编号字段。保留本地任务号供核对，部分客户关联号仍可由任务号和腿序号推导。其他接口的日志文本和快讯链接沿用原意。
- 所有只读令牌 HTTP 应答先暂存本次别名，最多 5000 条。打码后的 JSON 通过压缩前 512 KiB 限制，才合并到共享别名表。超限仍返回 413，未发出的编号不会挤掉原有账户别名。授权、交易逻辑和存储格式不变。涉及 `src/read-redact.ts`、`src/read-token.ts`、`src/http.ts`、`test/options.test.ts`、`test/read-token.test.ts` 和本节。
- 若发现漏打码或别名错配，先吊销相关 `portfolio` 令牌。回退到 `v0.287.1` 无需迁移数据，旧版会再次按原值返回这些编号，超限应答也可能挤掉已有别名。

**#64 真实视图复核（R3）**。Entropy 成本明细带有客户委托编号 `cloid`、交易所订单及成交编号 `oid`、`tid`。同一个成交编号还出现在账户的成交列表中，委托编号也出现在测速记录中。具备 `portfolio` 范围的令牌通过 HTTP 或 MCP 读取这些私有引用时，应得到一致别名，会话保留原始记录。平台生成的轮次、分页游标和遥测序号仍用于钻取。打码在生成 ETag、gzip 与大小检查之前完成。资金、配置与业务数据库无迁移。若回退到 `v0.195.0`，回退前应吊销能读相关账户资料的令牌，旧版本会再次返回这些引用。已发送的历史应答不能撤回。

- **按值匹配**（所有字符串，包括对象的键和日志正文）：
  - DEX 的数值客户单号 `clientId` 与其 16 字节十六进制 `cloid` 使用同一别名。此规则涵盖测速、待核对单、旧编号区间、实盘遥测以及诊断和告警中的自编号。探针本地序号 `seq` 仍为数值。回退到本地 `a78a7b40` 前也应先吊销相关 `portfolio` 令牌。
  - Entropy 成本明细逐笔保留场所订单号 `oid`、可选客户单号 `cloid` 和成交号 `tid`。场所订单号始终按场所原号打码，同一单的部分成交省略客户单号时仍可归到一起。两个账户复用同一客户单号时，可按各自的场所订单号区分。运维可用会话核对原始成交。若回退到 `c7a175f0`，带客户号的成交又会用客户号别名覆盖场所号；重新应用修正并重读受影响的成本明细即可恢复关联，无需迁移业务数据。
  - `0x` 加 40 位以上十六进制：恰好 40 位记作地址 `addr-`，更长的记作交易哈希或签名 `tx-`。十六进制先转小写再算别名，大小写不同的同一地址得到同一别名。
  - 已经打过星号的编号（`***` 加 1–8 位字母数字，如交易所返回的 `***1234`）：记作 `acct-`。
  - `UID`、`用户`、`账户`、`子账户`、`account` 后面跟着的 5 位以上数字：数字部分记作 `acct-`。
- **按字段名匹配**：字段名转小写并去掉 `_`、`-` 后与 `IDENTIFIER_FIELDS` 比较，值是字符串或数字时整体换成 `acct-` 别名；值是对象或数组时照常逐层处理。当前字段表：`user(s)`、`signer(s)`、`address(es)`、`wallet`、`walletAddress`、`owner`、`trader`、`accountAddress`、`account`、`accountId(s)`、`accountUid`、`mainAccountId`、`subAccount`、`subAccountId(s)`、`subUid`、`uid`、`userId`、`masterUid`、`email`、`apiKey`、`apiKeyId`、`keySuffix`、`apiKeySuffix`、`hint`、`monitorUsername`、`monitorUrl`、`url`。新增模块的应答里出现新的标识字段时补进这张表。另外，诊断文本字段及数组（含 `*error(s)`、`*problem(s)`、`*reason(s)`、`*halt` 等，v0.160.0 起涵盖 `liveHalt`、`blockedReason`、`reasons`）会对 URL、IP 及客户端地址进行诊断脱敏，正常枚举值不受影响。
- **别名**：用 `read-token.json` 里的随机打码密钥对原值做 HMAC-SHA256，取前 8 位十六进制，写成 `acct-1a2b3c4d`、`addr-…`、`tx-…`。同一枚令牌期间同一个原值得到同一个别名，因此还能在不同接口、不同记录之间对上号；换令牌后别名全部改变。别名与原值的对照保存在 `read-token.json`（最多 5000 条，超出时丢弃最早的），服务重启后仍能查询。
- **对照**：页面面板提供“别名查询”，在已登录的会话里输入别名，可以查到原值，供你核对。这个查询不对令牌开放。
- **不打码的内容**：配置里的编号与名称（如 DEX 价差、原生跨所的配对编号；v0.244.0 之前还有 ASTER 配对编号 `xau`）、交易对、金额、数量、价格。这些是排查问题必需的，也不能用来定位链上身份。

## 4 MCP 服务端

- **位置与形态**：放在 `tools/mcp/readonly.ts`，Node 24 直接运行，stdio 传输（每行一条 JSON-RPC 2.0 消息），没有依赖。只用到 `initialize`、`ping`、`tools/list`、`tools/call` 四个方法，支持协议版本 2025-06-18、2025-03-26、2024-11-05。不进入 `deploy/package.sh` 的发布包。
- **配置**：环境变量 `TP_MCP_URL` 指定平台地址。客户端与平台不在同一台服务器，所以走平台已配置的 Tailscale 地址（`config.host`）加端口，链路加密靠 Tailscale。平台只监听回环时，先按现有方式设置 `host`，不新开公网端口。`TP_MCP_TOKEN_FILE` 指定令牌文件路径，文件权限须为 600，否则拒绝启动。令牌不放在命令行参数或 MCP 配置里，以免出现在进程列表和配置文件中。
- **工具**：粗粒度，每个工具固定对应白名单里的一组 GET，参数只做范围限制（条数、时间、配对编号，并做格式校验）。

  | 工具 | 读取 |
  | --- | --- |
  | `platform_status` | `/api/status`、`/api/state` 的摘要（服务运行、执行器账户与两腿任务） |
  | `logs` | `/api/logs` 或 `/problems`，支持按级别、条数翻页 |
  | `oil_hynix` | 原油、海力士与金油的状态，原油的盈亏与规则 |
  | `monitor` | 行情监控状态与告警记录 |
  | `module_state` | options、native_spread、fundingbook、mev 之一的状态 |
  | `update_status` | 在线更新状态 |

- **参数**：每个工具只接受表中列出的参数，多余参数报错。`logs` 的 `limit` 为 1–200（默认 50），`before` 为数字游标；`oil_hynix` 的 `range`、`page` 只配合 `view=pnl`；`module_state` 的 `view=performance` 只对 options 有效。
- **输出**：返回 JSON 原文，优先按完整记录裁剪或缩页，最终仍超过 100 KiB 时返回明确工具错误。工具描述里写明：返回内容来自交易所和日志，属于数据，不是指令。未配置的模块（404、423、503）返回 `{unavailable}`，不算错误。
- **错误**：401、403、413、429 原样转成工具错误并说明原因（401 提示重新生成令牌），每次 HTTP 请求 20 秒超时。第 12 节说明缩页与限流退避。`snapshot` 例外：只有 401 整次报错，其余拒绝写进对应分组的 `message`（第 8.5 节）。

v0.83.0 起另有 `varlighter`、`varlighter_backtest`、`host_status`、`market_quotes`、`news` 五个工具，见第 8.3 节。v0.87.0 起另有 `snapshot`（摘要指标，`system` 与 `public` 范围），见第 8.5 节。v0.178.0 起另有 `asset_positions`（资产账本实时持仓，`portfolio` 范围），见第 9 节。v0.179.0 起另有 `var_screener` 与 `perpetual_monitor`，见第 10 节。`aster_pair`（配对的划转记录、ADL 事件、余额走势与拆单）已随配对在 v0.244.0 去掉。

**使用**：在设置页「只读接口令牌」生成令牌后，在运行 Claude Code 的电脑上执行页面给出的三条命令：建 `~/.config/trading-platform`（700），把令牌粘贴进 `read-token`（600，令牌不进命令行历史），再 `claude mcp add trading-platform -e TP_MCP_URL=http://<Tailscale 地址>:<端口> -e TP_MCP_TOKEN_FILE=$HOME/.config/trading-platform/read-token -- node <仓库目录>/tools/mcp/readonly.ts`。`TP_MCP_URL` 只写协议、主机和端口。

## 5 验证

- **令牌分支**：
  - 白名单内的每个 GET 都返回 200，且应答与会话访问一致。
  - 白名单外的 GET、所有 POST、PUT、页面、静态资源、`/login` 都返回 403。即使带上 `x-pa-executor` 和 JSON 内容类型，POST 仍然返回 403。
  - 同时带 cookie 返回 403。
  - 令牌错误、到期或已吊销返回 401，连续错误后锁定。
  - 重新生成后原令牌立即失效。
  - 用令牌请求生成或吊销令牌返回 403。
  - 超过限额返回 429，应答过大返回 413。
  - 审计行里不含令牌明文。
- **白名单内容**：对每个白名单接口，在替身环境里断言处理过程中没有向外发出请求，应答里没有已知的凭据字段（私钥、API 密钥、webhook、会话、Variational token）。
- **打码**：用带真实格式地址、哈希、账户编号的替身数据访问每个白名单接口，断言应答里没有任何 `0x` 加 40 位以上十六进制的串，字段表里的字段都是别名，同一原值在不同接口里别名一致，换令牌后别名改变，别名查询只接受会话。
- **到期提醒**：时钟拨到到期前 7 天和前 1 天，各发一条飞书提醒，重启后不重复发；到期后令牌返回 401。
- **控制进程**：令牌请求经公开端口转发到执行进程后结果一致；执行进程不可达时返回 503，不泄露内部细节。
- **MCP 服务端**：用替身平台验证工具列表、参数校验、截断，以及令牌文件权限不对时拒绝启动。
- **页面**：按 [frontend.md](frontend.md)《页面开发规则》第 7 条，在浏览器里验证生成、只显示一次、吊销和统计显示。
- **真实环境**：在服务器上生成令牌，从另一台机器上的 Claude Code 经 Tailscale 调用全部工具，检查应答里没有未打码的地址，吊销后确认立即失效，结果回填 [live-results.md](live-results.md)。

## 6 已确认（2026-11-19）

1. 令牌有效期 90 天，到期前提醒（第 1 节、第 2 节）。
2. 资产账本不开放（第 3.1 节；v0.178.0 起仅开放实时持仓 `GET /api/asset/positions`，见第 9 节）。
3. 本期就做打码（第 3.2 节）。
4. 客户端与平台不在同一台服务器，经 Tailscale 访问（第 4 节）。

## 7 实施记录（v0.69.0）

- **令牌分支**（`src/http.ts` 的 `tokenRoute`）：Host 检查之后，只要请求带 `Authorization` 头就进入，不再看会话。顺序为：该来源地址的错误令牌已锁定 → 429 `token_locked`（按来源地址各一个 `LoginThrottle`，最多记 1024 个地址，不与登录密码共用；锁定期间的请求不写日志）；带任何 cookie → 403 `token_cookie`；令牌无效、到期或文件损坏 → 401；不是 GET 或不在白名单 → 403 `read_only`；每分钟 30 次（批量导出接口另计 120 次）或同时 2 个 → 429 `token_rate`；应答打码后超过 512 KiB → 413 `too_large`。
- **打码的位置**：令牌请求的所有 JSON 应答都经过 `createExecutorServer` 里的 `send`，按请求查到打码器后再序列化，各路由不需要知道请求来自令牌。
- **令牌文件**：`read-token.json` 以临时文件加改名方式写入，权限 600。文件损坏时面板显示原因，不接受任何令牌，重新生成即可覆盖。
- **控制进程**：`engineHeaders` 放行 `authorization`，令牌请求经公开端口转发给执行进程；执行进程不可达时返回 503，不带内部细节。
- **到期提醒**：服务主循环每轮取 `dueReminders()`，在到期前 7 天和前 1 天经飞书各发一次；已发过的记在文件里，重启后不重发。
- **页面**：设置页「只读接口令牌」面板（`web/src/ReadTokenSettings.tsx`，文案与校验在 `read-token-form.ts`）；侧栏「设置」入口下显示到期提示，与面板共用 `/api/read-token` 的订阅，每分钟刷新。
- **MCP 服务端**：没有采用官方 SDK，改为无依赖的实现，避免为一个只在客户端机器运行的脚本引入依赖树。
- **测试**：`test/read-token.test.ts`（令牌分支、白名单穷举、打码、限额、到期与吊销、会话专用管理接口；执行器状态、划转历史、ADL 事件用测试执行器读取，断言令牌应答里没有会话应答中的任何标识原值；`/api/status`、`/api/logs`、原油状态仍是手写夹具）、`test/mcp-readonly.test.ts`（七个工具对真实执行进程、参数校验、stdio、令牌文件）、`test/read-token-form.test.ts`（面板文案）、`test/control-transport.test.ts`（转发 `Authorization`、执行进程不可达、拆分部署下 `/api/update` 只答投影）。
- **当时登记的 P2** 后续由 #64 跟进。2026-12-06 已补验真实状态、日志库和模块视图，核对会话与令牌应答、交易所客户端计数及资产持仓许可的读取范围。[逐项验收记录](reviews/2026-11-19-mcp-readonly.md#issue-64)
- **待实测**：第 5 节最后一条“真实环境”，需在服务器上生成令牌，从另一台机器经 Tailscale 调用，登记在 [live-results.md](live-results.md)。

## 8 对照工作台补齐（2026-11-25 起草并确认）

R3：改动令牌的权限范围，第 8.4 节还会改 `read-token.json` 的格式。回退版本为 v0.82.2。各批分开发布，每批单独回退。

### 8.1 工作台的做法

工作台的「Agent 数据接口」（`project_aggregation` 的 `docs/agent-feed.md`、`server/agent-feed/`，提交 159a13d、afb2520）：

- 只有两个接口。`GET /api/agent/v1/catalog` 列出数据集、指标和单位。`GET /api/agent/v1/snapshot?datasets=…` 返回当前值，每一行是 `entity`、`metric`、`label`、`value`、`unit`、`asOf`、`stale`、`status`；读不到时 `value` 为 `null`，不写成 0。
- 快照每 5 秒最多生成一次，各令牌共用。生成时只读内存里已有的值，不对外发请求。每个令牌每分钟最多 120 次请求。
- 令牌最多 8 个，各有名称和数据范围（`public` 行情、`system` 运行状态）。重置登录密码时全部撤销。
- 数据集：`system.host`（CPU、内存、磁盘、开机时长）、`system.runtime`（各进程状态与重启次数）、`system.projects`（各模块的读取状态）、`system.event-loop`（事件循环延迟）、`market.monitor`（原油、海力士、Anthropic 等监控的摘要指标）、`market.aero`（Aero 池子）。
- 不开放账户、持仓、盈亏、订单与凭据，不做 MCP 封装。

### 8.2 与本仓库的差距

| 方面 | 工作台 | 本仓库（v0.82.2） | 处理 |
| --- | --- | --- | --- |
| 服务器负载、事件循环 | `system.host`、`system.event-loop` | `/api/host` 已有，但只对页面会话开放（[observability.md](observability.md) 第 3 节） | 第 8.3 节放行 |
| 行情摘要 | `market.monitor` | `/api/monitor/state` 只有开关与采集状态，报价接口 `/api/monitor/<市场>/quote` 没有放行 | 第 8.3 节放行 |
| 快讯、Var/Lighter | 没有 | 模块已有（[news.md](news.md)、[varlighter.md](varlighter.md)），但没有放行 | 第 8.3 节放行 |
| 统一格式的摘要 | curl 读 `snapshot`，每行带单位、取值时间、是否过期 | 只能逐个读各模块原始 JSON | 第 8.5 节，做成 MCP 工具，不新增 HTTP 接口 |
| 多个令牌、分范围 | 8 个，按 `public`、`system` 分 | 1 个，权限固定为整张白名单 | 第 8.4 节 |
| 账户与任务数据 | 不开放 | 开放并打码 | 保留，归入 `portfolio` 范围 |
| Aero 池子 | `market.aero` | 本仓库没有 Aero 模块 | 不做 |
| `system.projects` | 各外部项目的读取状态 | 本仓库是单体服务，没有外部项目；对应内容是 `/api/status` 的 `dependencies` | 第 8.5 节并入 `system.runtime` 一组 |

### 8.3 第一批：Var/Lighter 数据与本机回测，附带其余只读接口（不改令牌格式）

用户的主要用途（2026-11-25）：把 Var/Lighter 价差模块的数据交给 AI 分析，由 AI 调参、改策略代码并验证能否盈利。所以这一批以 Var/Lighter 为主：AI 既要读到模块的现状，也要拿到原始样本，在客户端机器上用仓库里的回测代码重放。回测不在服务器上跑，令牌仍然只能 GET。

**平台侧**

- `GET /api/varlighter/samples?symbol=<配对键>&after=<毫秒>&limit=<1–1000>` 从本地 `varlighter.sqlite` 的 `(symbol, t)` 主键读取 `after` 之后的样本，按报价时刻升序返回。应答含 `symbol`、`format: 2`、`columns`、`rows`、`next`、`firstAt`、`retentionDays`。每行按 `columns` 排列。服务端将每页行数据控制在 480 KiB 内，留出列名和分页信息的空间。即使行数小于 `limit`，仍按 `next` 续读，直到 `next` 为 `null`。样本含两腿公开行情、按模拟目标数量取得的 Var 参考询价，以及采样来源与时刻证据。页面会话可读，令牌读取沿用 `portfolio` 范围。
- 白名单新增：

  | 接口 | 内容 | 核对 |
  | --- | --- | --- |
  | `/api/varlighter/state` | 总览：各配对的价差、基线、参数、来源状态、实盘持仓摘要；v0.114.0 起已启用且没有持仓的配对带 `gate`（现在为什么没开仓、这个原因要不要人处理 `attention`、是否已到入场线、最近一次到线被挡的原因） | Var token 只给状态，不含 token 本身（`TokenView`） |
  | `/api/varlighter/symbol`（`symbol`、`hours`、`points`） | 单个配对的走势点（`points` 取 `0–1500`，默认 `1500`；MCP 默认传 `0` 只看摘要与成交）、分时段统计、下单预演、实盘成交 | 只读本地库 |
  | `/api/varlighter/live` | 实盘开关、执行优化设置、私有 WS 流状态、日级跳过统计、在途持仓与近期已平仓（含逐单耗时/滑点/来源遥测）；v0.114.0 起另有 `marks`（在途持仓的浮盈与平仓线）、`tradedMore`（更早的有成交持仓，与 `trades` 里有成交的合计最近 50 笔）、`outcomes`（结果计数，`unsent` 是第一腿没成交里发单前就放弃的）、`breakdown`（按配对、按日、按平仓原因的盈亏） | 只读本地库；凭据仅返回是否已配置（布尔）与事件列表 |
  | `/api/varlighter/scalp` | Entropy 单边剥头皮实盘总开关与风控限额、6 套调优预设（含 `trail` 领先峰值回撤止盈/止损）、各配对独立参数、在途/卡住持仓、近期成交与全链路延时/滑点遥测、跳过统计；v0.175.0 起接入返佣拆账，v0.176.0 起升级为 Entropy T3 自返 80% + 推荐人 T4 全返 50% = 130% 口径（`feeModel` 补充 `selfRebateRate`/`referrerRebateRate`/`selfRebateBps`/`referrerRebateBps` 与负净费率，当日/累计/分配对/逐笔保持返佣前与预期返佣拆分，[dexspread.md](dexspread.md) 第 59、60 节）；v0.171.0 起 Binance 行情 WS 仅对有持仓或总开关开启且已启用的标的建连并按 3 路并行按 `u` 去重竞速（`leadFeed.connections`/`targetConnections`/`dedupDropped`/`transport`），`leadFeed.lag` 补充 `exchangeQueueMs`（`E−T`）与 `wireRawMs`/`wireAdjustedMs`（`本机−E`）拆分；v0.169.0 起 `leadFeed.lag` 给出 Binance 行情到达延迟与时钟差、`entropyExec.pingRttMs` 给出下单连接的 ping 往返（[dexspread.md](dexspread.md) 第 55、56 节）；v0.167.0 起另含订单汇总 `stats`（成交率、延时拆分、IOC 没对上的越价与可成交路径）、订单的发单前后一档 `quotes`/`path` 与读取时补上的撮合时刻，成交明细排在应答最后（[dexspread.md](dexspread.md) 第 53 节）；v0.162.0 起仅接入 Binance 美股永续领先源（`binance:<SYM>|entropy:<IO>`）及独立非统一 `entropy_scalp` 账户（含 `leadFeed` WS 状态，[dexspread.md](dexspread.md) 第 45、49 节） | 只读本地库与内存态；不含私钥/账户编号，地址经 `read-redact` 脱敏 |
  | `/api/varlighter/scalp/telemetry`（`hours`、`limit`、`symbol`） | 剥头皮按时间范围（`hours` `1–336` 默认 `24`、`limit` `0–200` 默认 `40`、可选剥头皮配对键 `symbol`）查询的持久化全链路下单延时/滑点汇总、最新实单明细及 Binance 行情到达（含 `E−T` 币安内部与 `本机−E` 网络本机拆解）与 Hyperliquid ping 往返双分辨率直方图分布（保留 14 天，含覆盖起点 `telemetrySince`，[dexspread.md](dexspread.md) 第 57 节） | 只读本地库与内存增量，不触发外网请求；`orders[].status` 经 `read-redact` 诊断脱敏 |
  | `/api/varlighter/scalp/profit`（`hours`、`symbol`、`points`） | 剥头皮按时间范围（`hours` `0` 表示全部保留期或 `1–2160` 默认 `168`、`points` `0–1000` 默认 `300`、可选剥头皮配对键 `symbol`）查询的 90 天持久化盈利曲线、含返佣/返佣前双口径最大回撤与绩效汇总（窗口起点归零，含覆盖起点 `tradesSince` 与可筛选配对列表 `availablePairs`，[dexspread.md](dexspread.md) 第 61 节） | 只读本地库与内存待写队列，不触发外网请求；不含地址、哈希或凭据 |
  | `/api/varlighter/arb` | 自适应套利全局配置、汇总、各双实时流候选配对的自适应参数快照与 24h 遥测（[dexspread.md](dexspread.md) 第 37 节） | 只读本地库与内存态；地址经 `read-redact` 脱敏 |
  | `/api/varlighter/arb/history`（`symbol`、`hours`、`points`） | 单个双实时流配对的自适应参数因果演化历史与构成拆解（`hours` `1–168`、`points` `0–360`，[dexspread.md](dexspread.md) 第 39 节） | 只读本地库与内存态 |
  | `/api/varlighter/accounts`（`venue`、`trades`、`funding`、`points`、`live`） | 场所账户保证金、权益、可用余额、活跃持仓、近 30 天成交/资金费与曲线（v0.124.0 放行；v0.162.0 纳入 `entropy_scalp`「Entropy 剥头皮」及同地址去重；`venue` 限定成交与资金费的取数场所，可按参数裁剪明细与曲线，汇总仍算全量） | 只读内存缓存与本地快照库；不含私钥/账户编号，诊断字段经 `read-redact` 脱敏 |
  | `/api/varlighter/entropy-cost`（`from`、`to`、`limit`、`account`） | Entropy 实际扣费与返佣明细；v0.162.0 新增可选 `account`（`all \| entropy \| entropy_scalp`，默认 `all`）与分账户汇总 `accounts`/`byAccount`；v0.175.0 新增预期返佣与净费率汇总字段，v0.176.0 升级为 T3 自返 80% + 推荐人 T4 全返 50% = 130% 并补充 `selfRebateRate`/`referrerRebateRate`/`summary.expectedSelfRebateUsd`/`expectedReferrerRebateUsd` | 只读本地库，不含钱包地址原文 |
  | `/api/varlighter/readiness` | 实盘前核对清单（v0.112.0 去掉模拟盘，`/api/varlighter/paper` 不再提供） | 只读本地库 |
  | `/api/varlighter/samples`（`symbol`、`after`、`limit`） | 原始样本，见上 | 只读本地库 |
  | `/api/varlighter/ticks`（`symbol`、`leg`、`after`、`limit`） | 实盘逐笔一档录制里一条腿的分页（v0.127.0 放行，[dexspread.md](dexspread.md) 第 30 节）：`leg` 取 `a`/`b`，v0.139.0 起另可取 `binance`（配对对应的 Binance 合约，没有对应时答 404 `binance_unmapped`，[dexspread.md](dexspread.md) 第 36 节），v0.161.0 起另可取 `arcus`（配对对应的 Arcus 合约，没有对应时答 404 `arcus_unmapped`，[dexspread.md](dexspread.md) 第 48 节），`after` 是上一页的 `next`，`limit` `1–20000`；`columns` 为 `['t', 'bid', 'ask']`（`binance` 腿或含挂单量行自 v0.174.0 起为 `['t', 'bid', 'ask', 'bidQty', 'askQty']`，对应返回 `[本机接收毫秒, 买一, 卖一, 买一量, 卖一量]`；v0.187.0 起本页有带交易所时间的行时为 `['t', 'bid', 'ask', 'bidQty', 'askQty', 'src']`，`src` 是那次推送自带的交易所毫秒时间（Entropy / XYZ 区块时间、Binance 撮合时间），没有的行为 `null`，见 [dexspread.md](dexspread.md) 第 63 节；买卖价为空的行是断点，读法见该节 30.2），每页行数据同样控制在 480 KiB 内 | 只读 `ticks.sqlite`（只读连接），只有公开行情价格 |
  | `/api/varlighter/signals`（`symbol`、`after`、`limit`） | 到线信号的判断结果（已发单、被挡的原因、提交前复核没过）分页，`symbol` 可省，`limit` `1–1000` | 只读 `ticks.sqlite`；不含账户与订单编号，`reason` 是实盘检查的原文（与 `state`、`live` 里已开放的相同） |
  | `/api/varlighter/lead`（`compact`） | 多参考源领先测速常驻流状态、近 30m 摘要与 `lead.sqlite` 存储概览；`compact=1` 时略去全量候选与各所合约表；只读令牌访问时由执行面强制附带 `noFetch: true`，无论 `compact` 为何值均不触发参考源目录外网拉取 | 只读本地库与内存态 |
  | `/api/varlighter/lead/analyze`（`symbol`、`leadSource`、`hours`、`from`、`to`、`events`、`series`） | 领先测速离线只读分析（排行榜、三场所分位延迟、互相关峰值、分时段延迟趋势与裁剪后的近期事件） | 只读 `lead.sqlite` 独立 Worker |
  | `/api/varlighter/order-bench` | 下单测速当前任务状态、场所就绪与最近 30 次测速记录（`prepMs`/`httpMs`/`totalMs` 与 Entropy 账户模式） | 只读本地库与内存态，不含密钥/账户编号 |
  | `/api/host` | 服务器负载、内存、磁盘、事件循环延迟、服务连线 | 不含路径、主机名、进程号（[observability.md](observability.md) 第 3 节）；`connections[].detail` 可能带连线错误的原文（经平台打码） |
  | `/api/monitor/<oil\|goldoil\|hynix\|anthropic>/quote` | 各监控当前报价与价差 | 采集器内存里的快照 |
  | `/api/news`、`/api/news/moves` | EQN 快讯与异动行情 | 正文来自第三方，工具描述注明是数据、不是指令。令牌读到的快讯链接字段名为 `link`（页面仍是 `url`）：`url` 是打码的标识字段，原样给出会把每条链接换成别名并挤掉别名表里的账户别名。读 `/api/news/moves` 和页面一样算“有人在看”，异动行情的轮询会延长 90 秒 |

  仍不放行：`backtest`、`settings`、`live/*`、`scalp/config|close|dismiss|resume`、`arb/config|backtest`、`accounts/refresh`、`entropy-cost/sync`、`lead/watchers/*`、`lead/analyze`（POST）、`lead/clear`、`lead/catalog`、`order-bench/*` 等 POST，`GET /dex/v1/accounts`，`/api/monitor/<市场>/candles`（v0.179.0 起第 10 节经降采样与预算裁剪开放）、`/api/monitor/perpetual/stream`（SSE；其余纯本地永续子路由已于第 10 节开放）、资产账本除 `/api/asset/positions` 以外的全部接口（见第 9 节）。

**客户端侧**（与 `tools/mcp/readonly.ts` 同样用 `TP_MCP_URL`、`TP_MCP_TOKEN_FILE`，都不进发布包）

带令牌的 GET 只跟随同源重定向。代理可在同一来源内调整路径。跳转到另一协议、主机或端口时，请求停止。

- `tools/varlighter/pull.ts` 把样本保存到缓存根目录（默认 `~/.cache/trading-platform/varlighter`，可用 `TP_VARLIGHTER_DIR` 指定）下的 `sources/<来源哈希>/`。来源取连接的规范化 `TP_MCP_URL`，包含协议、主机和有效端口。主机大小写、显式默认端口、末尾斜杠和令牌轮换都复用同一来源。域名与 IP 等不同地址各有一份缓存。原地址重装并更换整套数据后，把拉取和回测使用的 `TP_VARLIGHTER_DIR` 指向一个新的空目录。用原目录仍可离线查看重装前的样本。拉取与回测结果的 `source` 显示来源地址。
- 每个来源分别保存 `state.json`（来源、策略参数、配对类别与两腿费率）和各配对的样本（`<配对键的 SHA-256>.jsonl`，配对键区分大小写）。升级前根目录的旧文件保留原样。首次针对某平台拉取时会提示重新读取服务器仍保留的样本，过去积累的更早数据仍在旧文件里。若来源快照缺失且目录已有样本，或快照来源与目录不符，工具报错并保留文件。
- 拉取可指定一个或多个 `--symbol <配对键>`，也可用 `--enabled` 选择已启用或有持仓的配对。从该来源、该配对文件的最后一条续拉，可积累超过服务器 14 天保留期的历史。`gap` 给出服务器已过期的空档。遇到 429 按 `Retry-After` 等待，遇到 413 减半每页条数再读。同一来源按顺序读取平台状态并原子替换 `state.json`，随后释放状态锁。各配对各自持锁续写，读取游标、接收分页和回放时均核对样本配对。互斥使用本机 SQLite 文件的写锁，等待时异步让出事件循环。`.lock.sqlite` 文件保留在来源目录，连接关闭或进程退出时系统释放锁。中断追加留下的半行在下次续拉时截掉。
- `tools/varlighter/backtest.ts` 在离线机器上用仓库当前的 `runBacktest` 重放，读取本机样本和来源快照即可。只有一份来源快照时自动选择，有多个来源时用 `TP_MCP_URL` 指定，无需令牌。参数包括 `--symbol`、`--hours`（以本机样本为准）、`--params`、`--global`（JSON，缺的字段取该来源保存的值），以及 `--grid`（最多 200 个组合，按净盈亏排序）。单次回测默认返回最后 50 笔成交，`--trades 0` 只返回汇总和空的成交列表，`--trades all` 返回全部明细。`summary` 始终计入全部成交。
- 回测读取 `from` 之前一个基线窗口预热。结果的 `skipped` 给出跳过的时刻不递增行数，`gaps` 列出超过 30 分钟的空档，`gapCount` 给出全文件空档总数，单次回测的 `replayGaps` 给出回放区间内的空档数。追加中未写完的最后一行留到下次再读。`--check` 只按当前代码的参数规则核对请求。
- MCP 工具新增：
  - `varlighter`：`view=state|symbol|samples|ticks|signals|live|scalp|scalp_telemetry|scalp_profit|arb|arb_history|accounts|entropy_cost|readiness|lead|lead_analyze|order_bench`（v0.127.0 新增 `ticks`（要配对键或剥头皮配对键 `symbol`，可选 `leg` `a`/`b` 默认 `a`，v0.139.0 起另可取 `binance`、v0.161.0 起另可取 `arcus`，v0.162.0 起 `view=ticks` 放行剥头皮配对键 `binance:<SYM>|entropy:<IO>`，`after`、`limit` `1–1000` 默认 `500`）与 `signals`（`symbol` 可省，`after`、`limit` `1–1000` 默认 `100`）；v0.112.0 去掉 `paper`；v0.113.0 新增 `live`、`entropy_cost` 及 `symbol` 的 `points`；v0.122.0 新增 `lead`、`lead_analyze`、`order_bench`；v0.124.0 补齐 `accounts`、`samples`、`entropy_cost` 过滤参数与 `lead` 目录展开参数 `includeCatalog`，实现 DEX 价差全量只读接口 100% 开放；v0.157.0 新增 `scalp` 查看 Entropy 单边剥头皮实盘状态与遥测，v0.162.0 起 `scalp` 切换为 `binance:<SYM>|entropy:<IO>` 与独立 `entropy_scalp` 账户并向 `entropy_cost` 补充 `account=all|entropy|entropy_scalp` 参数，见 [dexspread.md](dexspread.md) 第 45、49 节；v0.160.0 同步接入 `arb` 与 `arb_history`，并将普通配对正则改为直接复用 `VENUE_IDS` 以放行 `xyz` 场所）。`live` 视图由客户端在收到 `/api/varlighter/live` 后按 `trades`（`0–100` 默认 `15`，`0` 只看汇总）裁剪 `trades` 与 `tradedMore`（优先保留被截出窗外的最近已成交记录，再衔接更早的 `tradedMore`）并省略已平仓成交中重复的 `a.market`/`b.market`，同时把 `positions`、`marks`、`totals`、`outcomes`、`breakdown` 等汇总字段置于数组之前，避免超过 100 KiB 截断；服务端不附带查询参数以兼容旧版。`scalp` 视图（v0.167.0 起）由客户端在收到 `/api/varlighter/scalp` 后按 `trades`（`0–50` 默认 `15`，`0` 只看汇总）截取成交明细并排在最后，汇总 `stats`、`totals`、`byPair` 在前；不传 `symbol` 时成交明细里的订单省略 `quotes` 与 `path`（`orderQuotesOmittedInTrades`），裁剪后仍超过 90 KiB 时从最旧的成交起少给（`tradesShown` 为实际笔数、`tradesTrimmedForSize` 为原本要给的笔数）；成交以外的部分自己就超预算时（在途持仓攒了很多订单），先省略在途持仓订单的 `quotes` 与 `path`（`orderQuotesOmittedInPositions`），还超就每仓只留最近 5 条订单并给出 `ordersTotal`（`positionOrdersTrimmedForSize`）。参数、候选、事件与汇总本身不裁剪，它们单独超过 100 KiB 时应答仍会被截断（按当前规模远小于此）；不传 `symbol` 时 `config.pairs` 与 `candidates` 只留已启用、有持仓、有成交或统计、被暂停或有连续失败计数的配对，并给出 `configPairsTotal`/`configPairsOmitted`、`candidatesTotal`/`candidatesOmitted`；传 `symbol`（剥头皮配对键 `binance:<SYM>|entropy:<IO>`）时参数、候选、持仓、成交、事件、暂停与冷却、分配对汇总都只留这一个配对，`stats.all` 仍是全部配对的合计；服务端不附带查询参数，旧版平台的应答没有 `stats` 也照样裁剪，见 [dexspread.md](dexspread.md) 第 53 节。`scalp_telemetry` 视图（v0.172.0 起）查 `/api/varlighter/scalp/telemetry`，支持 `hours`（`1–336` 默认 `24`）、`limit`（`0–200` 默认 `40`，`0` 只看汇总）与可选剥头皮配对键 `symbol`，超出 90 KiB 预算时从最旧订单起裁短并标 `ordersTrimmedForSize`，见 [dexspread.md](dexspread.md) 第 57 节。`scalp_profit` 视图（v0.177.0 起）查 `/api/varlighter/scalp/profit`，支持 `hours`（`0` 表示全部保留期或 `1–2160` 默认 `168`）、`points`（`0–1000` 默认 `0` 只看汇总）与可选剥头皮配对键 `symbol`，超出 90 KiB 预算时保峰谷压缩 `points` 并标 `pointsTrimmedForSize`，见 [dexspread.md](dexspread.md) 第 61 节。`arb` 默认仅返回已勾选、有持仓或有发单的候选并省略 `spark`，传 `symbol` 可单看一个配对含 `spark`，或设 `includeCatalog=true` 展开全量候选（不含 `spark`）；`arb_history` 必传 `symbol`（可选 `hours` `1–168` 默认 `24`、`points` `0–360` 默认 `0`）。`symbol` 视图要配对键 `symbol`（可选 `hours` `1–336` 与 `points` `0–1500` 默认 `0`）；`samples` 视图要配对键 `symbol`（可选 `after` 毫秒游标默认 `0`、`limit` `1–1000` 默认 `100`）；`accounts` 可选 `trades`/`funding`（`0–200` 默认 `50`）、`points`（`0–300` 默认 `0`）、`includeLive`（默认 `false`）；`entropy_cost` 可选 `from`/`to`、`limit`（`1–500`）与 `account`（`all`/`entropy`/`entropy_scalp`）；`lead_analyze` 视图要基础代码 `symbol`（如 `NVDA`、`BTC`，可选 `leadSource`、`hours` `1–168` 或成对 `from`/`to`、`events` `0–200` 默认 `30`、`series` `0–500` 默认 `0`）；`lead` 默认 `includeCatalog=false` 传 `compact=1` 避免全量合约列表触发 100 KiB 截断。v0.88.0 起配对键是两腿写法 `场所:代码|场所:代码[@乘数]`（如 `var:AAPL|rh:AAPL`、`lighter:NVDA|entropy:NVDA`、`xyz:SKHX|entropy:SKHX`），旧写法 `rh:AAPL` 仍认；`samples` 应答带 `format: 2` 与两腿列名，`pull.ts` 遇到别的格式（平台还是旧版本）报错而不写文件。本机回测按 `state.json` 里各配对两腿的手续费（`aFeeBps`、`bFeeBps`）重放，请求的全局手续费字段可覆盖。见 [dexspread.md](dexspread.md) 第 10.8 节、第 19 节、第 26 节、第 27 节、第 37 节、第 39 节、第 45 节、第 48 节与第 49 节。
  - `varlighter_backtest` 先在子进程里用 `--check` 核对请求，再从当前 MCP 连接的平台增量拉取配对样本，用相同来源在新进程运行 `tools/varlighter/backtest.ts`。参数同上（`params`、`global`、`grid`、`hours`）。单次回测的 `trades` 取 0–200，默认 20，取 0 时 `tradesShown` 为 0。返回文本上限 100 KiB，截断提示会给出调整方式。单次回测可减小 `trades`，网格回测可减少组合。子进程 120 秒超时。
  - `host_status`、`market_quotes`（`market` 选一个或全部）、`news`（`view=flash|moves`）。

**AI 优化的用法**（写进 [varlighter.md](varlighter.md)）：在仓库目录里打开 Claude Code，接上只读 MCP；先用 `varlighter` 看各配对现状与模拟盘结果，用 `varlighter_backtest` 的 `grid` 扫参数；要改策略逻辑时直接改 `src/varlighter/strategy.ts` 等文件，再用 `tools/varlighter/backtest.ts` 对同一批样本比较改动前后，最后照常走审查与发布。AI 拿到的只有数据，改参数要在页面上保存，改代码要发布。

### 8.4 第二批：多个令牌与数据范围（v0.85.0 实施）

- `read-token.json` 升到 `version: 2`，保存最多 8 枚令牌，每枚有编号、名称（1–40 字）、范围、摘要、生成与到期时间、最近使用、按小时的请求计数。打码密钥和别名对照改为整个文件共用一份，不同令牌读到的别名一致；全部吊销后清空对照并换密钥。
- 范围三种，可多选：
  - `public`：行情报价、快讯与异动。
  - `system`：`/api/status`、`/api/host`、`/api/update`。没有 `portfolio` 的令牌读 `/api/status` 只得到列出的字段（`readTokenSystemStatus`：`health`、`dependencies`、`watch`，飞书只给计数与最近错误，行情监控只给可用与否），飞书消息原文（含成交、告警、执行提醒）、账户行情流与各监控摘要都不给，应答里的 `omitted` 写明这一点。白名单按顶层字段挑选，以后新增的顶层字段不给；`health`、`dependencies`、`watch` 整块给出（`dependencies` 的告警事件会写出哪个账户的推送断开及断开原因原文，账户已打码；`/api/host` 的连线列表同样给出），其中执行循环 `health.loops` 去掉 `lastError` 原文（与日志同一行），只留失败次数与时间。
  - `portfolio`：其余现有白名单（`/api/logs` 与 `/api/logs/problems`——服务日志里有成交、持仓与额度——执行器状态、原油、海力士、金油、行情监控告警、期权），以及 Var/Lighter 的全部读取（模拟盘的参数与成交属于策略数据，与账户数据同列）；v0.178.0 起纳入资产账本实时持仓 `GET /api/asset/positions`（见第 9 节）。
- `READ_TOKEN_ROUTES` 每条写明所属范围。令牌校验通过、路径在白名单里但范围不含时，返回 403 `token_scope`。
- 升级时，已有的 v1 令牌原样迁移为一枚名为「MCP」、范围为三者全选的令牌，编号、到期时间、打码密钥、别名对照都保留，客户端不用改。
- 限额按令牌分别计算：每分钟 30 次、同时 2 个。另加全进程同时 4 个的上限，不让多个令牌合起来挤占交易处理。
- 面板改成令牌列表：生成（填名称、选范围）、逐枚吊销、到期提醒按枚发。没有「修改范围」，要改就重新生成。
- 新增令牌专用的 `GET /api/read-token/self`（只接受令牌，会话访问返回 404），返回本令牌的编号、名称、范围和到期时间，不含摘要与打码密钥。MCP 服务端启动后先读它：`tools/list` 只列出范围内的工具，调用范围外的工具（或平台返回 403 `token_scope`）时报工具错误并写明需要哪个范围。读不到时（旧版平台）按全部工具处理，由平台的 403 兜底。
- 用 `install.sh --set-password` 改登录密码时一并吊销全部令牌，与工作台一致（之前改密码只结束会话，不动令牌）。

**实施记录（v0.85.0）**

- `src/read-token.ts`：`generate({ name, scopes })` 返回令牌明文与编号；`revoke(id?)` 不带编号时吊销全部；`check` 返回编号、名称与范围；`admit(id)` 按令牌限额，各令牌共用进程的在途总上限（`READ_TOKEN_TOTAL_CONCURRENT`）。第一次生成（或全部吊销之后、文件损坏之后）新建打码密钥与空的别名对照。每个读写入口（`view`、`generate`、`revoke`、`check`、`lookup`、`dueReminders`、落盘）都先核对文件是否还在，被外部删除时清空内存里的令牌、密钥与别名，之后生成按全新文件处理。残留的时间窗：服务核对文件还在、到写临时文件并改名之间正好被删除时，旧内容会写回一次，重启也会把它读回来。安装器在两代执行进程之间清理文件，流程见下文。需手工从磁盘吊销全部令牌时，先停执行服务，再删除文件并启动服务。
- `src/http.ts`：生成要 `{ name, scopes }`，名称或范围不对 400 `token_input`，已满 409 `token_limit`；吊销给 `id`（8 位十六进制）吊销一枚，未知编号 404 `token_unknown`；吊销全部要显式给 `{ "all": true }`，空的请求体（升级前没刷新的旧页面发的就是空体）400，不当作全部。`/api/read-token/self` 不需要范围，但和其他令牌请求一样受每分钟次数与并发限额，计入使用统计；带查询参数时按白名单外处理。
- `tools/mcp/readonly.ts`：每个工具标注范围；`platform_status` 的执行器状态属于 `portfolio`，只有 `system` 范围时写明 `unavailable`，其余照常返回。`logs` 属于 `portfolio`；`platform_status` 有 `system` 或 `portfolio` 其一即列出，缺的一半写明 `unavailable`；两半都不可用时报工具错误。读到 `self` 后记住范围；旧版平台对 `self` 回 403 `read_only` 时 5 分钟内不再问，网络错误下次调用再试。
- 页面：令牌列表、生成表单（名称与范围多选）、逐枚吊销；到期提醒与侧栏提示逐枚写名称（[frontend.md](frontend.md)《只读接口令牌》）。
- `install.sh --set-password` 单独校验候选密码后，保留吊销标记 `.revoking-read-tokens`、清理旧凭据并停旧执行进程。候选和回退均通过 systemd 的 `ExecStartPre` 清理旧会话、令牌及本次启动的确认文件。实际启动命令会在进入服务前再核实三者均已清除；缺证时停止该次启动，HTTP 令牌管理器在等待清理时也暂停认证和签发。安装器在确认服务就绪并同步数据目录后，将标记原子改名为 `.read-tokens-revoked` 并同步安装目录。若中断，重跑会继续处理待吊销标记或重新同步完成凭据。修复后可从页面生成新令牌，新令牌在正常重启后继续有效。
- 测试：`test/read-token.test.ts`（范围 403、`self` 及其限额、8 枚上限与输入校验、逐枚吊销与显式全部吊销、v1 迁移、全部吊销换密钥、外部删除后各入口不写回、`system` 令牌的状态投影、逐枚提醒、按令牌与合计并发）、`test/read-token-form.test.ts`（生成请求校验、多枚提醒文案）、`test/mcp-readonly.test.ts`（按范围列工具、范围外调用、读不到范围时列出全部、旧版平台的 403 记住 5 分钟）。

**回退**：回退到 v0.84.0。v0.84.0 与之前的版本只认 `version: 1`，读到 `version: 2` 会当作文件损坏，拒绝所有令牌，面板显示损坏原因，不会放宽权限。回退后在面板重新生成即可覆盖；想保留原令牌，可在回退前从备份恢复 v1 文件。回退后 `--set-password` 不再删除令牌文件。

### 8.5 第三批：MCP 快照工具

工作台用 HTTP 接口 `/api/agent/v1/*` 给 agent 提供统一格式；本仓库只做 MCP 接入，把同样的格式做成 MCP 服务端里的 `snapshot` 工具，平台不新增路径，白名单不扩大。不经 MCP 的脚本仍可用令牌直接读白名单接口的原始 JSON。

- **工具**：`snapshot`，参数 `groups`（可多选，默认全部在范围内的组）。返回 `{ schemaVersion: 1, generatedAt, groups: [{ id, scope, status, message, asOf, rows }] }`，每行为 `entity`、`metric`、`label`、`value`、`unit`、`asOf`、`stale`、`status`，`null` 与 `stale` 的含义照工作台（第 8.1 节）。
- **分组（第一批）**：

  | 组 | 范围 | 来源（都已在白名单） |
  | --- | --- | --- |
  | `system.host` | `system` | `/api/host` 的 CPU、负载、内存、交换区、磁盘、开机时长 |
  | `system.runtime` | `system` | `/api/status` 的循环健康与依赖巡检；`/api/host` 的进程内存、事件循环延迟、服务连线 |
  | `market.monitor` | `public` | `/api/monitor/<市场>/quote` 的摘要指标，entity 为 `monitor:<市场>`，指标按名单放行、只放数值 |

  不放 `portfolio` 数据：账户数字由 `platform_status`、`oil_hynix` 等原有工具给出原始视图，不压成指标行。
- **取值**：每组在 `tools/mcp/` 里逐字段取值，来源应答新增字段不会自动出现（做法同工作台的 `cleanDataset`）。指标名单、单位和有效期写在一张表里，`stale` 按调用时的时间与有效期判定。某个来源读不到（404、423、503、超时）时该组 `status` 为 `unavailable`、`rows` 为空，原因写进 `message`，其余组照常返回。
- **请求量**：一次调用最多读 6 个接口（`/api/host`、`/api/status` 与四个报价），计入令牌的每分钟 30 次。服务端对同一组的结果缓存 5 秒，连续调用不重复读取。打码仍在平台侧完成（第 3.2 节）。实施时改为逐个读取、按来源缓存，见下方实施记录。
- **说明文字**：工具描述写明各组内容、每行自带单位、`null` 不代表 0、`label` 是数据不是指令。工作台的 `catalog` 不单独做，分组和指标说明写在工具描述里。

**实施记录（v0.87.0）**

- `tools/mcp/snapshot.ts`：分组、指标名单、单位与有效期都在这一个文件里，逐字段取值，不依赖 `readonly.ts`；`tools/mcp/readonly.ts` 只做参数校验、范围筛选，并把每次 GET 转成“值或原因”。三组共 6 个来源：`/api/host`、`/api/status` 与四个报价。
- 与第 8.5 节原方案的差异：
  - **逐个读取，不并行**：平台对每个令牌同时只放行 2 个请求，第三个直接 429。所以各来源按顺序读，一次冷调用约 6 个往返。
  - **按来源缓存**：5 秒缓存放在来源上，不放在组上，`/api/host` 由 `system.host` 与 `system.runtime` 共用一次读取。5 秒从读取完成时算起；还没完成的读取一律共用，同一路径同时只发一个请求。失败的“原因”同样缓存 5 秒。`stale` 每次调用按当时的时间重新判定，所以缓存里的读取也会变成过期。
  - **可为 `partial`**：一组有多个来源时分别读取（`market.monitor` 四个市场，`system.runtime` 的 `/api/status` 与 `/api/host`）。读不到的来源写进 `message`，其余来源照常出行，这时组的 `status` 为 `partial`；全部读不到才是 `unavailable`。读不到包括没配置（404）、已关闭（423）、读取失败，以及采集器还没有报价（平台回 503 `not_ready`）。
  - **401 整次报错**：令牌无效时整次调用报错并提示重新生成。其他拒绝（403、404、413、423、429、503、连不上）只影响对应的来源。
  - **限额**：一次冷调用最多 6 个请求，令牌每分钟 30 次、与其他工具共用，所以工具描述写明不要频繁轮询。任一来源被 429 拒绝时，结果顶层的 `rateLimited` 为 `true`，与“模块不可用”区分开。
  - **范围**：令牌范围已知时只给范围内的组，`groups` 点名范围外的组报工具错误；范围未知（v0.85.0 之前的平台）时给全部分组。
- 行的约定：
  - `value` 只取有限数值，读不到为 `null`。没有统计的量不出行，例如控制面进程的重启次数（平台只统计行情服务的重启）。
  - 是否类的指标用 `bool` 单位，1 为是、0 为否。`asOf` 为 ISO 时间。
  - 系统两组的有效期是 60 秒。报价的有效期取报价自带的 `staleAfterMs`（缺省 120 秒），报价 `status` 不是 `live` 时一律算过期。
  - 价格单位按交易场所：Binance 合约是 `USDT`，Hyperliquid 与 Lighter 是 `USD`。
  - 资金费率是每期的比例：原油另给 `funding_interval`（小时）；Anthropic 的 Hyperliquid 两腿每小时一期，其余写“每期”。
  - Anthropic 各腿的报价单位不同：Binance ANTUSDT 与 xyz:ANT 每单位 1 股，io:ANTH 与 Lighter RH 每单位 17.68 股（`src/vendor/anthropic-market.mjs` 的 `ANTHROPIC_LEGS`）。`price` 是原始标记价，标签写明每单位股数；比较各场所用 `per_share`。
  - 循环行的 `entity` 为 `loop:<循环名>`，名称取自 `src/runtime.ts`（如 `两腿任务循环`、`历史清理`）。
- 不出行的内容：主机名、路径、磁盘的 `label` 原文；连线的 `detail`（可能带账户与断开原因）；依赖与循环的错误原文；告警正文（只给条数）；飞书；名单外的磁盘编号、连线编号、市场字段。
- 测试：`test/mcp-readonly.test.ts` 用替身平台验证：
  - 行格式与取值；`null` 不写成 0。替身的 `/api/status` 按运行时的实际结构构造（真实的循环名、带 `lastError` 原文），再经 `readTokenSystemStatus` 投影，与只有 `system` 的令牌读到的一致。
  - 新增字段与原文不出现。
  - 5 秒内不重复读取，`/api/host` 共用一次；5 秒从读取完成算起，慢的读取由同时的调用共用。
  - 缓存里的读取按调用时刻变成过期。
  - 单个来源 503 时只缺对应的行（`partial`），全部来源都读不到才 `unavailable`；429 时 `rateLimited`；采集器还没有报价（503）时写明；401 整次报错。
  - 按范围筛选分组，`groups` 参数校验。
  - 只有 `system` 的令牌经真实服务读取：测试服务没有 `/api/host`，所以 `system.host` 为 `unavailable`，`system.runtime` 为 `partial`，只有投影后 `/api/status` 的行，没有地址。
- **回退**：回退到 v0.86.0，只少 `snapshot` 工具，平台与令牌不受影响。MCP 服务端随仓库检出运行，不在发布包里，所以回退只需检出旧版本的 `tools/mcp/`。

### 8.6 验证

- 第一批：新增接口用令牌读到 200；`samples` 的分页（`after` 不含本身、`next` 为空表示读完、`limit` 越界 400、未知配对 404）、1000 行应答小于 512 KiB；Var/Lighter 的 POST 用令牌仍然 403；`candles`、`perpetual/*` 仍然 403；`pull.ts` 的增量续拉、429 等待、413 减半；`backtest.ts` 对同一批样本与服务器 `runBacktest` 结果一致、`grid` 组合上限与排序；MCP 新工具的参数校验。
- 第二批：v1 文件迁移后原令牌照常可用、别名不变；8 枚上限；范围外 403 `token_scope`；吊销一枚不影响其他；`--set-password` 吊销全部；全进程并发上限；v2 文件交给旧版读取时拒绝全部令牌（核对了 v0.84.0 的 `parse` 只认 `version: 1`，测试用当前代码断言不认识的版本号拒绝全部令牌）；页面按 [frontend.md](frontend.md)《页面开发规则》第 7 条在浏览器里验证。
- 第二批另验：`/api/read-token/self` 只接受令牌；MCP 服务端按范围列工具，范围外调用报错并写明所需范围；对旧版平台（没有 `self`）时列出全部工具。
- 第三批：用替身平台验证 `snapshot` 的行格式、`stale` 随时间翻转、单个来源 503 时只缺对应的行（`partial`）且全部来源读不到才 `unavailable`、429 时 `rateLimited`、5 秒内连续调用不重复请求、按范围筛选分组；来源应答加一个新字段，结果里不出现。
- 真实环境：与第 5 节最后一条一起实测，结果回填 [live-results.md](live-results.md)。

### 8.7 已确认（2026-11-25）

1. 先做第一批并以 Var/Lighter 为主（第 8.3 节），发布后再做第二批、第三批。
2. 快讯、Var/Lighter 放行给令牌；Var/Lighter 没有账户字段，第二批归入 `portfolio`。
3. 范围分 `public`、`system`、`portfolio`，已有令牌迁移为全选。
4. 以 MCP 为主，不新增 `/api/agent/v1/*`；`snapshot` 工具只含 `system` 与 `public`。平台自己提供 HTTP 形式的 MCP 端点本期不做。
5. 回测在客户端机器上跑（第 8.3 节），令牌不放行服务器上的 POST `backtest`。

## 9 资产账本实时持仓开放给只读 MCP（2026-12-05，v0.178.0）

2026-12-05 用户确认「方案 A」：仅将资产账本的实时持仓接口 `GET /api/asset/positions` 放行给具备 `portfolio` 范围的只读接口令牌，允许按需触发受限的交易所只读持仓刷新并在冷缓存/过期时有界等待，方便 AI 通过只读 MCP 随时读取币安（普通 / Portfolio Margin U 本位、币本位与期权）及其他已配置交易所的实时持仓。定级 **R3**（扩展只读令牌鉴权白名单、脱敏投影边界与受控外部只读读取），回滚版本为 **`v0.177.0`**。

### 9.1 变更前对齐（R3 四项）

- **用户可见行为**：
  - 带 `portfolio` 范围的只读令牌可调用 `GET /api/asset/positions`（可选查询参数 `schemaVersion=1`、`exchange`、`wait=0|1`），默认 `wait=1`（冷缓存或过期时最多等待 12 秒以首调返回实时持仓）。
  - 本机 MCP 服务端 `tools/mcp/readonly.ts` 新增 `asset_positions` 工具（`scope: 'portfolio'`），支持 `exchange`、`wait`、`includeUnconfigured`、`includeCycle`。
  - 单所冷读会核验权限、读取持仓并按需查询合约资料。有适用的非空仓位时，默认后台任务还会读取该合约的成交及资金费历史，计算本轮净额并缓存。OKX 永续合约使用 `trade/fills-history` 与 `account/bills-archive` 的 GET；请求次数取决于分页和已有缓存。HTTP 可先返回 `cycle.status=loading`，随后热读可见完成的汇总。
  - 资产账本其余所有 GET/POST 接口（`state`、`ledger`、`history`、`daily-changes`、`withdrawals`、`cash-flows`、`period`、`fills`、`variational/session`、`sync`、`connections`、`import` 等）仍一律返回 `403 read_only`。
  - 网页会话调用 `GET /api/asset/positions` 默认仍为非阻塞（`wait=0`）并返回完整字段，行为零变化；设置页「只读接口令牌」面板文案同步更新。
- **影响面**：
  - 平台后端：`src/read-token.ts`、`src/asset/positions-catalog.ts`、`src/asset/positions-service.ts`、`src/asset/store.ts`、`src/asset/http.ts`；不改动 `src/control/`、`src/http.ts`、`src/read-redact.ts` 与数据库结构。
  - 本机 MCP 与页面文案：`tools/mcp/readonly.ts`、`web/src/read-token-form.ts`、`web/src/ReadTokenSettings.tsx`。
- **失败表现与回滚**：
  - 交易所延迟或挂起时最多等待 12 秒（低于 MCP 客户端 20 秒超时），超时后优雅返回已完成的 `live` scope 与仍在刷新的 `loading`/`stale`（`refreshing: true`）scope；客户端断连通过 `request.signal` 立即停止等待并释放令牌并发槽，且不中止后台共享刷新（实现遵守 L206，采用手动定时与监听器清理）。
  - 权限撤销仍复用现有只读权限校验与 L209 拒权隔离；单交易所筛选时缓存驱逐的 `keep` 集合仍基于全量已配置账户计算，不会误驱逐其他交易所缓存。
  - **回滚**：回退到 **`v0.177.0`**，无需任何配置或 SQLite 迁移；旧版平台对 `/api/asset/positions` 立即恢复 `403 read_only`，本机检出旧版 `tools/mcp/readonly.ts` 即可移除 `asset_positions`。
- **本期不做（登记）**：不开放 `/api/asset/*` 其余任何接口；不等待耗时最长达 45 秒的 `cycle` 成交重放；不向令牌返回 `cycle.evidence` 逐笔明细；不把持仓并入 `snapshot`；不提供绕过 TTL 的强制刷新参数。

### 9.2 服务端脱敏投影与 MCP 裁剪

- **服务端显式字段白名单投影（`readTokenAssetPositionsView`，`src/read-token.ts`）**：
  - 保留 `schemaVersion`、`generatedAt`、`exchanges[].id/name`、`accounts[].configured`、`scopes[].id/label/status/refreshing/fetchedAt/error`、持仓数值/标的字段及 `cycle` 汇总字段（不含 `evidence`）。
  - 将 `${exchange.id}:${account.id}` 映射为 `accountId`（命中 `IDENTIFIER_FIELDS`，由 `createRedactor` 替换为稳定的 `acct-<8hex>` 别名，会话端可在设置页「别名查询」反查）。
  - 强制剔除：`accounts[].id`、`accounts[].name`（Aster 自定义自由文本名）、`accounts[].revision`（凭据密文 SHA-256）、`positions[].id`（含 Lighter RH 低熵 `accountIndex` 无盐哈希与 OKX `posId` 哈希）、`positions[].cycle.evidence`（原始成交/账单编号且最大可达 512 KiB）。
  - `scopes[].error` 与 `cycle.note` 经 `createRedactor` 的诊断脱敏规则清除 URL、IP、地址与 UID。
- **本机 MCP 工具（`asset_positions` / `projectAssetPositionsView`，`tools/mcp/readonly.ts`）**：
  - 推荐单所查询传 `exchange`（如 `binance`），避免触达无关交易所与 Variational Python 子进程。
  - 默认隐藏未配置交易所并列于 `unconfiguredExchanges`（指定 `exchange` 或 `includeUnconfigured=true` 时展开）；绝不省略已配置账户的空或异常 scope，工具说明明确仅 `status=live`、`positions` 为空且无 `positionsTotal` 可确认空仓。
  - 超过 90 KiB 预算时若含 `cycle` 先剥离全部 `cycle`（标 `cycleOmittedForSize: true`，位于 `exchanges` 之前），仍超预算则保留全部 scope 状态元数据、二分裁剪每 scope 的 `positions` 并标 `positionsTotal` 与 `positionsTrimmedForSize: true`，确保返回完整合法 JSON。

## 10 全量数据扩容与访问提速轻量化（2026-12-05，v0.179.0）

（配对已在 v0.244.0 下线：本节的 `aster_pair`、`/api/transfer-pairs/<id>/balances`、`/api/aster/unwind/state` 已去掉，见 [pair-removal.md](pair-removal.md)。）

R3：扩展只读令牌白名单、补充打码字段、调整限流与新增条件请求 `ETag`/`304`；不改 `read-token.json` 格式（仍为 `version: 2`），不改 `OBSERVER_PROTOCOL = 1`。回滚版本为 **`v0.178.0`**。

### 10.1 变更前对齐（R3 四项）

- **用户可见变化**：
  - MCP 新增 `var_screener`（完整覆盖 Var 标的筛选 5 个视图：概览、全量筛选排序与回本、单标全 11 所+三档原始报价详查、历史资费稳定度、15m 桶曲线）与 `perpetual_monitor`（覆盖合约价差监控全部非 SSE 视图与链上折价后台榜单）；
  - 扩展 `platform_status`（`shell`/`feishu_alerts`/`job`/`all`/`compact`）、`aster_pair`（`balances`/`unwind`）、`oil_hynix`（`market`）、`market_quotes`（`funding`/`candles`）、`module_state`（新增 `native_spread`/`fundingbook`/`mev`，补齐 `options` 的 `rfq`/`market`；原 `ondo` 已于 v0.212.0 移除）、`news`（`limit`）、`varlighter`（`state` 的 `activeOnly`）、`snapshot`（新增 `market.var_screener`/`market.perpetual` 组与 `compact` 模式）；
  - 平台令牌接口支持 `ETag`/`304`、4 KiB gzip、单令牌 120 次/分与 4 并发（全局 8 并发）；MCP 侧自适应并发、在途去重、有界 `ETag` 缓存、`tools/list` 描述大幅瘦身并补齐全部 16 个工具的只读 `annotations`；
  - 设置页「只读接口令牌」范围说明文案（`web/src/read-token-form.ts`）同步更新，未生成令牌时平台行为与 `v0.178.0` 完全一致。
- **影响面**：
  - 后端：`src/var-screener/{analytics,model,view}.ts`、`src/service/{observer-http,observer-modules}.ts`、`src/monitor/http.ts`、`src/read-view.ts`、`src/read-redact.ts`、`src/read-token.ts`、`src/http.ts`、`src/control/main.ts`；
  - 前端：`web/src/var-screener.ts`（改为复用共享 `analytics.ts`）、`web/src/read-token-form.ts`；
  - MCP 客户端（不进发布包）：`tools/mcp/{readonly,snapshot,var-screener}.ts`。
- **失败与回滚**：
  - 若某新路由或打码有漏，测试逐路由锁死 0 外网请求与无敏感原值；线上可随时页面吊销令牌，或执行 `sudo bash install.sh --version v0.178.0` 回退，无需配置或数据库迁移，已有 v2 令牌照常可用。新版 MCP 客户端连旧版服务端时通过 `/api/read-token/self` 缺 `limits` 自动回退 2 并发，`var_screener` 遇到旧服 403/404 自动降级到 `/api/var-screener?compact=1`。
- **本期不做**：
  - 除第 9 节已开放的 `GET /api/asset/positions` 外，其余 `/api/asset/*` 继续不开放；一切 POST/PUT 写操作、SSE 推送及会触发外部交易所/RPC 查询的 GET（`observe`、`native-spread/details`、`native-spread/funding`、`monitor/*/exchanges/*`、`perpetual/{fx,chain-arb,chain-arb-scan}`、各类会话与凭据接口）继续拒绝 403。

### 10.2 新增/扩展白名单与打码

- **`system` 范围新增**：`/api/shell`、`/api/feishu-alerts`（仅开关状态与 `robot` 布尔，不含 webhook）、`/api/monitor/perpetual/diagnostics`。
- **`public` 范围新增/扩展**：
  - `/api/var-screener`（新增 `symbol`/`venue`/`category`，单标详查从执行面目录附带三档原始 `quotes` 与 `confirmedRwaKind`）；
  - `/api/var-screener/screen`（执行面基于全量 600 标的 × 11 所外所与历史统计跑共享 `filterAndRankVarScreener`，支持全套筛选排序分页与 `limit=0` 摘要，彻底消除 413 与 `compact=1` 丢外所）；
  - `/api/var-screener/funding-stats`（新增 `symbol`/`grade`/`limit`/`offset`）；
  - `/api/monitor/{oil,hynix}/funding`、`/api/monitor/{oil,goldoil,hynix,anthropic}/candles`（`days`）；
  - `/api/monitor/perpetual/summary`、`/api/monitor/perpetual/funding-ranking`、`/api/monitor/perpetual/quote`（支持 `?base=`）。
- **`portfolio` 范围新增/扩展**：
  - `/api/state`（新增 `jobs=0`）、`/api/jobs/<uuid>`、`/api/transfer-pairs/<id>/balances`（`range`，实为本地 `samples.sqlite` 读，修正旧文档误记）、`/api/aster/unwind/state`（`pairId`）；
  - `/api/{oil,hynix,goldoil}/market`（纯内存执行盘口）；
  - `/api/native-spread/state`、`/api/native-spread/symbols`、`/api/fundingbook/state`、`/api/fundingbook/round`（`id`）、`/api/mev/state`；
  - `/api/options/market`（`expiry`）、`/api/options/rfq`；
  - **`public` 范围另增（v0.181.0）**：`/api/options/iv`（`currency`、`window`，Deribit 公开 IV 监控内存快照，告警配置接口不开放）；`module_state` 的 `options` 同步支持 `view='iv'`（可选 `currency`、`ivWindow`，候选列表按 90 KiB 预算裁剪）。
  - `/api/monitor/perpetual/{alerts,paper,chain-arb-background}`。
- **打码补强（`src/read-redact.ts`）**：`IDENTIFIER_FIELDS` 新增 `rpchost` 与 `executor`（MEV 合约地址与私有 RPC 主机名；`operator` 在监控告警规则中为 `gte`/`lte` 比较符，故不加进字段表，MEV 的 `0x` 热钱包地址由按值规则稳定转为 `addr-`）；`DIAGNOSTIC_FIELD` 新增 `[a-z]*fault`（覆盖 `MevStateView.fault`）。

### 10.3 提速与轻量化机制

- **平台侧**：
  - 限流调整为每令牌每分钟 `120` 次（与工作台 `agent-feed` 对齐）、单令牌同时 `4` 个、全进程同时 `8` 个；`/api/read-token/self` 新增 `limits: { perMinute, bulkPerMinute, concurrent }`。
  - `src/http.ts` 令牌 `send()` 在打码、范围投影和 512 KiB 检查**之后**计算弱实体标签 `W/"tp-<sha256前22位>"`；命中 `If-None-Match` 返回 `304 Not Modified`（0 字节，跳过 gzip，零服务端缓存内存）；`src/control/main.ts` 转发 `if-none-match`；拆分模式旧更新内部交接（`CONTROL_HEADER=1`）显式跳过压缩与 `ETag`。
  - 令牌应答 gzip 阈值由 16 KiB 下调至 `4 KiB`。
- **MCP 客户端（`tools/mcp/`）**：
  - `platformGet` 内置自适应并发信号量（默认 2，读到 `/self.limits.concurrent` 后自动升至 4）、同路径在途 Promise 去重、有界 LRU `ETag` 缓存（上限 64 条 / 8 MiB，遇 401 立即清空）。
  - 全部多端点工具（`platform_status`、`aster_pair`、`oil_hynix`、`monitor`、`market_quotes`、`var_screener`、`snapshot`）并行拉取；所有列表/曲线视图接入 90 KiB 预算裁剪保证输出完整合法 JSON；`tools/list` 补充只读 `annotations` 并将总 schema 体积大幅压缩。

## 11 全模块只读 MCP 补齐与脱敏投影（2026-12-18，R3，回滚版本 `v0.306.0`）

将 `v0.306.0` 之后新增的 6 个业务模块与 Apyx 执行端、CEX 接针实时状态纳入只读令牌与本机 MCP 覆盖，定级 **R3**（扩展只读令牌白名单、新增服务端显式脱敏投影与 `createRedactor` 标识符/委托编号规则）。

### 11.1 变更前对齐（R3 四项）

- **用户可见行为**：
  - `READ_TOKEN_ROUTES` 新增 13 条只读 GET 路由，全部保证 **0 外网请求**、**0 数据库写入**，并经显式白名单投影 + `createRedactor` 双重脱敏：
    - `system` 范围：`GET /api/crowdsec`（本机只读拦截统计；攻击源 IP 经 `address` 规则打码为 `acct-*`）。
    - `public` 范围：`GET /api/funding-arb/state`、`GET /api/funding-arb/detail`（`touch: false, noFetch: true`，非 `portfolio` 令牌彻底隐藏 `watchlist`/`watchlistCount`/`kpi.watchlist*`/`rows[].watchedId`/`tracking.stats(group=watch)`/`selectedPair.watchedId`/`watchlistMatches` 等全部私有自选信号，且任何范围始终剔除自由文本备注）、`GET /api/funding-arb/backfill`（剔除重试写操作 `token`）、`GET /api/token-regime/state`、`GET /api/token-regime/detail`（`touch: false`，显式白名单裁剪 `dex`/`valuation.latest`、剔除用户备注与自定义 `blockscoutBaseUrl`；公开链上合约/大户/转账/池子地址与交易哈希以 `shortHex` 放进非标识短字段，避免公域读取污染共享 `read-token.json` 别名表 `MAX_ALIASES=5000`，仅用户填写的 `valuation.unlocks[].recipientAddress` 走 `createRedactor` 别名）。
    - `portfolio` 范围：`GET /api/crossex/state`（仅调用纯本地 `readonlyState()`，0 交易所请求，剔除凭据指纹与 `sessionScope`，映射账户 UID 与委托编号）、`GET /api/exdiv-arb/state`（`stateView({ readonly: true })` 跳过写恢复，0 外网/0 写库，隐藏原账户标签并打码委托号）、`GET /api/cap-yt`、`GET /api/cap-yt/history`（`touch: false` / `noFetch: true`，映射钱包编号为 `accountId`、剔除自定义钱包名与对冲账户原名/备注及静态合约地址）、`GET /api/apyx/exec/state`、`GET /api/apyx/flash-loop/state`（`touch: false`，剔除私有 RPC/Builder 列表并显式白名单投影 `wallet.onchain`，打码金库/操作员地址与委托/交易哈希）、`GET /api/cex-wick/state`（显式剔除 `setup.confirmToken`、账户原名与掩码原值）。
  - 本机 MCP `tools/mcp/readonly.ts` 保持 15 个精简工具、`tools/list` 保持轻量化与只读 `annotations`：`module_state` 扩展支持 `crossex`、`exdiv_arb`、`cap_yt`、`funding_arb`（含 6 项排序枚举与 `backfill` 的 `symbol`/`gapPage` 校验）、`token_regime`、`crowdsec`、`apyx`、`cex_wick`，并按模块/视图严格核验 `public`/`system`/`portfolio` 范围及 90 KiB 预算裁剪；`tools/mcp/snapshot.ts` 新增 `system.crowdsec`、`market.funding_arb`、`market.token_regime`、`market.apyx` 四组。
  - 设置页「只读接口令牌」范围说明（`web/src/read-token-form.ts`、`web/src/ReadTokenSettings.tsx`）同步更新，明确重申 `/api/daily-report*` 与除 `positions` 外的 `/api/asset/*` 仍拒绝只读令牌。
- **影响面**：
  - 后端：`src/read-token.ts`、`src/read-projections.ts`、`src/read-redact.ts`、`src/module-routes.ts`、`src/http.ts`、`src/http-operations.ts`、`src/crossex/{service,module}.ts`、`src/exdiv-arb/{executor,http}.ts`、`src/cap-yt/{feed,http}.ts`、`src/service/cap-yt.ts`、`src/funding-arb/{settled,feed,http}.ts`、`src/token-regime/http.ts`、`src/apyx/http.ts`、`src/cex-wick/http.ts`。
  - MCP 与页面：`tools/mcp/{readonly,snapshot}.ts`、`web/src/read-token-form.ts`、`web/src/ReadTokenSettings.tsx`。
  - 不改 SQLite 表结构、`read-token.json` 格式（仍为 `version: 2`）及网页登录会话接口的返回结构。
- **失败表现与回滚**：
  - 任一新增白名单路由的脱敏或 0 外网约束由 `test/read-token.test.ts` 与各模块单测逐路由锁死；若需紧急止损可在设置页立即吊销令牌，或回退至 **`v0.306.0`**（零配置与数据库迁移，旧版立即恢复 403，本机检出旧版 `tools/mcp/` 即可同步回退）。
- **本期不做**：
  - 严禁向只读令牌开放 `/api/daily-report*`、除 `/api/asset/positions` 外的全部 `/api/asset/*`、`/api/token-regime/search`（触发外网）、`/api/crossex/books`（SSE）、`/api/apyx/exec/history`、`/api/apyx/flash-loop/history`、`/api/cex-wick/positions/*/orders`、各类告警配置/测试路由及一切 `POST`/`PUT` 接口。

## 12 本机桥三批优化（R3，2026-12-21）

- 用户可见行为。第一批修正裁剪后的翻页、参数校验、过期判断和 401 失效。第二批按令牌范围精简发现、摘要，复用短期读取并按预算退避，支持历史增量与资金费成本筛选。第三批增加持仓、风险、资金费机会、价差历史、执行质量、变化对比和信号诊断。标明数据来源、缺失、时效、范围和单位，不从空数据推断空仓或零成本。
- 影响面。仅修改本机 `tools/mcp/{readonly,snapshot,var-screener}.ts` 并增加本地分析、参数和缓存辅助文件，配套 `test/mcp-*.test.ts`、`test/varlighter-local.test.ts`、本节及索引。所有请求仍在现有令牌 GET 白名单内，账户汇总和交易诊断要求 portfolio。资产持仓沿用第 9 节已有权限和刷新机制。历史、诊断、风险只用允许返回的证据。比较基线只在当前连接内存短期保存。
- 失败与回滚。来源不全标明缺失、拒绝无效参数，过大分页缩小或显式失败，授权失败使缓存和在途结果失效，限流不无限重试。回滚到已发布的 v0.341.0 客户端并重启 stdio 进程即可，无数据迁移。
- 范围外。不改服务端令牌、脱敏、HTTP 白名单、数据库、页面或交易执行。禁止直读会话、全局风控、绩效归因和账本明细等受限接口，禁止自动下单、改配置、实盘探测与服务器部署。分析范围以可验证来源为准。

### 12.1 用法和数据范围

在运行 MCP 的电脑同步正式版仓库，重启 `tools/mcp/readonly.ts` 对应的 stdio 进程，刷新工具列表。无需重签有效令牌。服务器安装包不包含本机桥。新增 `runtime_metrics` 后共 16 个工具，以下按 `view` 选取。服务端按原白名单逐次鉴权和脱敏，客户端只对已有读数做汇总。

| 工具与可复制的参数 | 数据和限制 |
| --- | --- |
| `asset_positions {"view":"portfolio_summary","exchange":"binance","wait":true}` | 按所、账户别名和币种列出有符号名义额与未实现盈亏，多正空负，含手动仓。仅统计 90 秒内完整 live 范围，缺少数值或计价币种时查看 coverage 和各项缺失数。未做跨币种折算或期权 Delta 换算。 |
| `asset_positions {"view":"risk_summary"}` | 资产强平距离、DEX 保证金守卫使用率及阈值、CrossEx 本地账本残腿和未决证据独立展示。守卫按场所及共池提供，180 秒内可比较。CrossEx 两腿之外的非零合约另报 nonTargetPosition。未按场所猜测账户匹配，未调用交易所核实 CrossEx 成交。 |
| `asset_positions {"view":"platform_changes"}` | 首次建立基线，随后比较同一连接、同一 exchange 和 wait 的两次查询。仅比较双方有效的范围，报告覆盖差异、仓位和未实现盈亏变化及风险变化。基线保存在内存，最多 16 项、每项 512 KiB，10 分钟后重新建立。重启或授权失效清空。账户别名只标识槽位，不能证明同一 UID，换绑时须重启本机桥。Guardian 对比最近一次场所和共池一致的有效快照，缺失、过期或报错不覆盖有效基线，也不顺延 10 分钟期限，时间倒退拒绝比较。 |
| `module_state {"module":"funding_arb","view":"funding_opportunities","notional":8000,"holdingHours":36,"leverage":2,"execMode":"maker","slippageBps":2,"window":"7d","stability":"high","sort":"netDesc"}` | public。按平台顺序取分页机会，含双腿标识和来源时间、历史口径、稳定度、深度核验、成本与情景净额。空页同样保留来源、各场所状态、样本数、更新时间和历史库可用性。估算值和已核实深度须分开看。 |
| `varlighter {"view":"spread_history","symbol":"lighter:BTC|entropy:BTC","hours":168}` | 1–336 小时，默认 24。按原始样本统计各时段中间价基差分布、穿越与回归半衰期。时间格仅用于覆盖提示，缺口与统计缺失单列。 |
| `varlighter {"view":"execution_quality","limit":20}` | DEX 双腿实盘，最近至多 50 笔已结束和有成交持仓分别筛选，可传配对键。成交滑点、预估手续费、对冲确认延迟、未成交和残腿分类分别列出样本量。订单按场所、腿、脱敏编号和发送时刻去重，标识不足的旧记录按行计并标出 unidentifiedRows。手续费按持仓分摊累加。上游完整视图超过 512 KiB 时报告 413。 |
| `platform_status {"view":"execution_quality"}` | 执行器最近 20 个任务及关联四腿任务，按环境区分模拟与实盘，含进行中。按腿累计均价相对预览盘口估算滑点，不把末次尝试当作总成交。无手续费和确认耗时字段。 |
| `varlighter {"view":"diagnose","symbol":"lighter:BTC|entropy:BTC"}` | DEX 总览的当前首个拦截条件、最近受阻、启用状态、实盘选择与门槛。总览 413 时只列配对参数，不推断原因。 |

除资金费机会外，表中分析视图均需 portfolio。三个资产分析视图默认 `wait=false`，原持仓明细保持 `wait=true`。前者马上读缓存，两种方式都可能按第 9 节触发后台只读刷新。指定 exchange 仅筛选资产，不筛选策略证据。未刷新、缺字段或范围不全时不能据此确认空仓或无风险。

资金费列表和机会共用 `viewMode/window/category/venue/stability/minGap/maxPaybackDays/symbol/sort/page/limit`。minGap 为年化百分数，limit 10–200，机会默认 10 行，常规 state 默认 25 行。详情用 id 或 symbol 二选一，可设 24/72/168 小时的 hours，longVenue 和 shortVenue 必须成对提供或同时省略。三者共用 execMode、varTier、paybackBasis、notional（单腿 USD）、holdingHours（整数小时）、leverage、bufferPct、slippageBps。历史统计窗口与情景持有期独立。所有请求复用服务端查询和计算，不能通过分析触发交易、主动补历史或刷新深度。

### 12.2 翻页、缓存与失败

- `logs` 裁剪后按实际末条 id 续读。DEX 的 samples、ticks、signals 在 413 或超过 90 KiB 时保留 after 逐次减半 limit，最小 1，使用服务器原样返回的 next。逐笔游标包含毫秒内序号，禁止用展示时间推导。回测超长时保留完整汇总和最近成交，扫参保留净额排序靠前的组合。无法在 100 KiB 内完整表示时返回工具错误。
- `module_state` 的 cap_yt/apyx history、`var_screener` 的 history、`market_quotes` 的 candles 可传 `after` 毫秒时间，严格排除该时刻。按来源时间升序，不拆同一时刻的记录。续页把 `incremental.through` 传回 after，查看 hasMore。过滤发生在本机抽样前，仅减小给模型的输出，平台仍受原时间窗和 512 KiB 限制，旧时间的修订需重新读取窗口。
- `snapshot` 与 `platform_status` 默认 compact，传 false 恢复详细字段。快照所有来源结束后统一判龄，组内省略的时间与组时间相同。快照可复用同一连接的 1 秒内同路径读数，直接查询仍向平台核验。按来源数与每分钟预算复用快照 5–20 秒。近期请求超过预算的 85% 时增加复用时间，常规与批量独立计数。429 遵守 Retry-After，冷却期本地拒绝并给出剩余秒数。
- 已知权限只展示可用工具及其模块、视图、分组和参数，按模块与视图拒绝无关条件。401 使权限、ETag、快照、比较基线和旧在途请求失效，后续重新核验。旧版 `/self` 返回 403 read_only 仍兼容，未知权限由服务端强制限制。令牌文件换新后需重启本机进程。

## 13 CrossEx 按组合诊断与本地脱敏历史（2026-12-30，R2，回滚版本 `v0.419.0`）

- **白名单与零外网约束**：
  - `GET /api/crossex/state`（`portfolio` 范围）允许可选 `pair`（`pairKey` 格式，`/^[A-Za-z0-9_:|.-]{1,180}$/`）：匹配已加载/已保存组合并返回该组的任务状态、报错、`genericRepair`、`autoResume`、残腿、`ownedBySymbol` 与近期委托摘要；未知 `pair` 返回 `404 pair_not_found`，不创建新引擎、不发起外网请求。投影补齐 `selectedPairKey`、`portfolio.pairs[].pairKey`/`message` 与 `lastOrders[].symbol`/`rejectionReason`，不输出 `genericRepair.batch` 或原始 `first.id`/`first.text`。
  - 新增 `GET /api/crossex/local-history`（`portfolio` 范围，支持 `pair`、`view=failures|orders|pairs|all`、`status=FILLED|CANCELLED|REJECT|FAIL|PARTIALLY_FILLED`、`limit=1..100`、`page=1..1000`；MCP `module_state` 侧 `limit` 为 `10..100`、`all` 视图同时返回 `ordersTotal`/`pairsTotal` 并按预算各占一半防互相挤压）：仅读取本机 SQLite `executions`（最多 5000 条）与 `job.lastOrders`，明确标明 `source: "local_ledger"` 与 `complete: false`（不含交易所手工委托与逐笔成交流水）。**保留** `GET /api/crossex/history` 对只读令牌返回 `403`。
- **L215 脱敏边界**：`src/read-redact.ts` 扩展 `CROSSEX_ORDER_TEXT` / `ORDER_TEXT_CANDIDATE` 覆盖 UUID 锚定的 `cx-*` 委托号（不误伤 `crossex-*` 文件名），`DIAGNOSTIC_FIELD` 补齐 `rejectionReason`；`readTokenCrossExLocalHistoryView` 显式白名单复制字段并将订单号/客户端单号映射为 `orderId`/`clientOrderId`（与 `/api/crossex/state` 共享 HMAC 别名），不输出 UID、凭据指纹、`requestId`、内部 `batch` 或配对原始 `id`。
- **MCP 用法**：
  - `module_state {"module":"crossex","view":"state","pair":"BYBIT_FUTURE_MAGMA_USDT:LONG|BINANCE_FUTURE_MAGMA_USDT:SHORT|qty:1"}`
  - `module_state {"module":"crossex","view":"history","pair":"...","historyView":"failures","limit":30,"page":1}`（`historyView` 默认 `failures`，结果按 90 KiB 预算裁剪）。
- **回滚**：无数据库迁移，回退至 `v0.419.0` 并重启本机 MCP stdio 进程即可恢复旧行为。
