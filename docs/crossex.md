# Gate CrossEx 跨所模块：实施方案 v1.0

2026-11-13 用户决定工作台原有各模块都要在本仓库具备（见 [plan.md](plan.md)）。执行线（原油 O1–O4）完成后，下一个接入的是工作台“CrossEx”（`modules/crossex`）：在一个 Gate CrossEx 账户里，同时持有不同交易所的同币种永续合约，组成两腿对冲（资金费或价差套利）。本文是接入方案，按第 5 节分批实施；用户已决定先跳过实盘测试，待实测项记在第 6 节。

方案对照的工作台代码：`project-aggregation` main `7745181` 的 `modules/crossex`（来源 `hxx344/gate-crossex-arbitrage@804d284`，另合入 `640df2f` 资金费机会补丁）。

### 页面性能、图形与字号（R2，基线 v0.128.0）

对照工作台 `modules/crossex`（提交 `7745181`，此后没有新提交）复查后，在已接入的页面上做的提升。不改下单、撤单、凭据与库结构；回滚版本 v0.128.0（`sudo bash install.sh --version v0.128.0`，不涉及数据迁移）。

- 状态读取：`GET /api/crossex/state` 加 `history=0`，应答不带 `recentTrades` 与 `accountBook`（各最多 200 条），两份的 `AsOf` / `Error` 字段照常返回；不带这个参数时与原来一致。页面只有持仓子页读完整状态，交易、对冲、订单、设置四个子页带 `history=0`。服务自己的摘要行与 5 秒巡检也不再读这两份记录。运行时的改动在 `src/vendor/crossex/live-runtime.mjs` 的 `view({ includeHistory })`，文件头已注明。
- 重渲染：页面每秒走一次时钟。`DecimalValue` 加 `memo`；开仓容量的修订号按配置、订单、持仓记忆，不再每次渲染序列化；K 线的持仓线按内容记忆。价差趋势的采样留在模块里，切换子页或页签后不再清空（仍只属于本次页面会话）。
- 图形：K 线画满已加载的 240 根（原来只画最近 90 根），加最新价线，以及当前合约持仓腿的开仓均价线与强平价线；价格落在图表范围之外的线不拉伸纵轴，在图下用文字注明。读数改用指针事件，触屏可用。价差趋势加开仓价差参考线。收益构成由环形图改为带方向的横条，亏损时也画。账户总览给可用保证金、初始保证金加占比条，维持保证金率的条按 50% 与 80% 分档变色并配文字；分档只是页面提示，不是交易所的强平条件。订单与执行的状态改为带颜色分组的标签，委托与各腿加成交进度条；未识别的状态一律归入“待确认”一组。
- 文案与字号：页面上的“Monitor”改为“行情监控”。复制来的样式里 8–10 px 的字号统一抬到 11 px（外壳的下限），见 [frontend.md](frontend.md)《CrossEx 页》。
- 本地预览：`pnpm build:web` 后 `node scripts/dev-crossex.ts [--port 4733]`，真实外壳与 CSP 加替身数据，预览、下单、撤单一律拒绝；重新构建后要重启预览。

当时登记而未做的四项（执行队列上限、执行锁告警与恢复、成交索引与历史表清理、只读令牌白名单）已在下一节完成。

### 排队上限、执行锁恢复与历史行清理（R3，基线 v0.129.0）

上一节登记的四项。回滚版本 v0.129.0（`sudo bash install.sh --version v0.129.0`），不需要数据迁移：新加的索引旧版本不使用也不受影响，被清理的行旧版本同样读不到。

**1. 预览与刷新的排队上限**

- 用户可见行为：运行时的操作仍是一条串行队列。排队中的预览超过 4 个、刷新超过 3 个（含正在执行的）时，新来的预览或刷新立即返回 429“实盘请求较多，请稍后重试”，不再入队。确认、撤单、请求状态查询、连接与断开不设上限，行为不变。
- 影响面：`live-runtime.mjs` 的 `exclusive(fn, kind)` 与 `preview`、`refresh` 两个出口。服务自己的 5 秒巡检也走 `refresh`，已有 3 个刷新在排队时它这一轮被拒、下一轮再读，账户数据由排队中的刷新更新。
- 失败与回滚：上限只会多拒绝读操作，不放行任何原来被拒的写操作；被拒的预览没有落库，不产生可确认的预览。上限由 `queueLimits` 选项给出。
- 不做：不改队列的顺序，撤单仍排在它之前入队的操作后面。

**2. 执行锁失效后的告警与恢复**

- 用户可见行为：运行时的 `live_owner` 租约失效（事件循环停顿或系统时间跳变超过 60 秒）后，原来只能等 5 分钟后的“账户数据没有更新”提醒并手动重启。现在账户巡检每轮先看执行锁：失效时立即发一条飞书【CrossEx 执行锁失效】，等旧运行时的队列排空后在进程内重建运行时，成功后发【CrossEx 执行锁已恢复】。锁失效后、旧运行时开始停止前，确认与撤单被拒并带 `not_submitted`；停止期间返回 503“实盘服务正在停止”，不带这个标记，页面按结果未知去查请求状态，重建后得到原执行或 `not_submitted`。
- 影响面：`service/crossex.ts` 的 `createLockWatch` 与 `CrossexRuntime.live`（改为可替换，各路由每次取当前的运行时）；`live-runtime.mjs` 只多导出只读的 `ownsLock()`。重建与进程重启走同一条路：删掉旧租约、`recoverUnsent()` 把未发送的腿标为 `UNSENT`、发送中的标为 `UNKNOWN` 后按原订单标识只读核对，不重发任何订单。
- 依据与边界：本进程一直持有主机上的账户锁（`pa-executor-live/gate-crossex/<UID>`），同一 UID 没有第二个进程，所以失效的租约只能是本进程自己的。这与启动时删除旧租约是同一个前提：一个 UID 只有一个数据目录。运行中比启动时更保守：只删已过期的租约行；库里有未过期的租约（只可能来自另一个实例）时不抢占、不停止运行时，连续两轮都如此时发【CrossEx 执行锁被占用】提醒人工处理（系统时间前跳后又校回时，本实例自己的租约会短暂显得未过期，最长 60 秒后自行恢复）。服务停止过程中不再重建。
- 失败与回滚：旧运行时 30 秒内没有停完，本轮不重建，下一轮继续等，超过 5 分钟仍没停完再发一条请重启的提醒；10 分钟内只重建一次（按不受系统时间跳变影响的时钟计），再次失效时发一条提醒并在 10 分钟后重试；重建抛错时运行时保持停止状态（所有写请求 503），提醒重启服务。原有的 5 分钟“账户数据没有更新”提醒保留。
- 不做：不改租约时长与心跳间隔；配置了 `accountWriter` 的运行时不自动重建（本服务没有配置）。

**3. 成交索引与历史行清理**

- 用户可见行为：没有。页面与接口能读到的内容不变。
- 影响面：`live_trades` 加索引 `(version, created_at DESC)`（`CREATE INDEX IF NOT EXISTS`，与流水表已有的索引同形）。`src/crossex/retention.ts` 每 24 小时清理一次，只删读不到的行：
  - `live_previews`：未确认且过期超过 1 天的预览（确认时过期即拒绝；已确认的预览保留）。
  - `live_trades`、`live_account_book`：早于 90 天、且不在当前连接版本最近 200 条之内的行（页面只读当前版本最近 200 条，两边都按时间倒序、时间相同按 rowid 取；成交同步只回看上次同步前 60 秒，流水同步按检查点前进）。Gate 在 90 天后重报同一笔成交时会按新行写入，不再与旧行比对。
  - `terminal_candles`：每个合约每个周期只留最近 480 根（页面读当前周期之前最近 240 根）。按主键逐个合约周期处理，不扫全表。系统时间回拨超过 240 个周期时页面本会读到更早的 K 线，这些是公开数据，时间恢复后重新读取。
  - 每张表每轮最多删 5000 行，没删完 5 秒后继续。
- 失败与回滚：清理失败只记日志，不影响交易与读取。删除不可恢复；除上面写明的两种边角情况外，删的都是任何版本的页面与接口都读不到的行。`live_orders`、`live_executions`、`live_requests` 不清理。
- 不做：`live_requests` 没有时间列，且承担请求幂等，本次不动。

**4. 只读令牌放行 `history`**

- 用户可见行为：只读令牌可以带 `history=0` 读 `/api/crossex/state`，得到不含成交与流水的应答；不带时不变。
- 影响面：`src/read-token.ts` 白名单的一项。这个参数只会让应答变少，不触发任何交易所请求。`funding` 仍不放行。
- 不做：MCP 工具 `module_state` 暂不加这个参数（工具与服务分开升级，旧服务会拒绝未知参数）。

### v0.67.0 公开行情与交易执行（R3）

行情服务收集终端公开推送、各交易所原生深度（含 Kraken、Lighter 的临时 WebSocket）、公开 K 线和资金费。终端最多订阅 12 个不同合约，共用一条 Gate 公开连接。历史 K 线使用固定周期和 240 根目标窗口，历史资金费限制查询区间及向交易所请求的页数。公开协议只传合约身份和对应查询参数，保留来源时间。

取消公开查询会中止本次 REST 读取或关闭临时 WebSocket。多个查询同时等同一份原生合约元数据、资金费区间或 Binance 资金费周期表时，最后一个读者退出才中止共享读取。

执行服务持有 Gate 密钥、账户锁及 `crossex.sqlite`，负责原生合约身份、目录、汇率、账户读取、额度判断与签名发送。当前确认绑定各腿复核盘口的来源时间和行情连接代次；检查账户风险后、发送每一腿前都会再次核实有效性。行情连接断开后，终端清除实时盘口，每笔已受理订单继续按原标识查询或撤销。恢复后的新确认须取得新连接的有效快照。首次切换和回退目标 v0.64.0 见 [行情监控文档](monitor.md)。

### v0.68.0 开仓容量与终端共用展示深度（R2）

开仓容量面板和下单终端会在同一时刻读同一个合约的原生深度。`src/vendor/crossex/display-depth.ts` 让这两处共用读取：同一合约身份（交易所、合约、币种、数量单位、资产类别）同时到达的读取合并为一次，成功的盘口最多复用 1 秒，最多记 64 个合约。复用的盘口保留原来的来源时间，下游的新鲜度检查看到的是真实年龄。读取失败不保留；行情连接换代或本机时钟回拨后不复用。

下单预览、确认前复核、平仓预览与复核不经过这层共用，仍然各自读取深度（`createMarket` 的 `manualDepthReader`）。容量估算只用于面板展示，下单时照旧重新读盘口并复核。回退目标 v0.67.1，配置和数据不用改。

测试：`test/crossex-display-depth.test.ts`（合并、1 秒复用、来源时间、失败、换代、时钟回拨；容量读取走共用读取器，预览与复核走自己的读取器）。`prepareCrossex` 的接线由只在 Linux 上运行的 `test/crossex-service.test.ts` 覆盖。

### 终端 K 线与账户流水的历史同步

终端核实原生合约、计价结算币、数量单位和 Lighter 市场编号后，从 `crossex.sqlite` 恢复该身份与周期最近 240 根可用的已收盘 K 线。行情服务按执行端给出的时间范围读交易所。已补齐后每次只刷新当前柱，跨过收盘边界时核实新收盘并复核前一根。窗口内有缺口时再补最多两段，较早空缺五分钟后可重试。当前柱仅在本轮周期内展示，跨过收盘时刻后须重新从交易所读到才能存档。本机时钟回拨后，已经归档的 K 线在本地时钟再次经过各自的收盘时刻时直接恢复显示，重启和交易所暂时离线时也可恢复。等时钟追上该合约与周期最近一次采集后，终端再向交易所刷新。界面盘口与委托继续使用各自的实时校验。

资金流水按本地连接版本和已核实的 Gate UID 续读。旧库第一次从最近一天建立完整覆盖，并补足页面需要的较早流水。较早流水读取或入库失败时，已核实的新流水先保存并显示，缺少的旧页在后续轮询和重启后续补。此后从进度前一分钟重读，以流水 ID 去重，同时接收短暂迟到的记录。中断超过一天时逐日追到当前时间。每个固定区间每页 200 条，最多查八页，读到短页后才把该区间的流水和进度一起保存。若页间 ID 重复或达到页数上限，下轮缩小时间范围。同一毫秒仍读不全时保留进度，并在流水页显示原因。页面继续显示最近 200 条原始记录，来源时间对应已核实区间的末端。[Gate 账户流水 API](https://www.gate.com/docs/developers/apiv4/en/crossex/#query-account-asset-change-history)

可用 `sudo bash install.sh --version v0.69.1` 回退，保留已有配置和模块数据库。

### 浏览器复用终端已收盘 K 线与单腿委托身份核对（R3）

交易终端每次从 `/api/crossex/market?candles=blocks` 取得实时盘口、当前柱和最近 240 根窗口的历史版本。已收盘柱按 16 个周期分块，首次发送完整数据，后续只补新增、修订或本地缺失的部分。当前柱仅在所属周期内展示。浏览器按合约目录版本、交易所、币种和周期保存已收盘历史；切回页面和硬刷新时，用服务端核实的原生合约身份校验这些版本。图表的计价币取自原生行情。每个标签页记住最后选择的合约与周期。

本地 SQLite 沿用 v0.70.0 的原生合约身份和周期归档。Gate 目录版本变化会触发浏览器复核。原生合约、市场编号或数量单位变化时会读对应的独立归档。终端在页面隐藏、离线、切到其他页或刷新后保留已收盘柱。标签页记住每个合约与周期最后看到的当前柱采集时刻，回到页面后取得更新的交易所采样才恢复当前柱，即使两次采样的价格完全相同。

手动对冲两腿使用 `candles=none`，只读实时行情。终端与开仓容量在 Gate 目录版本和原生合约身份一致时共用一次盘口读取。任一方核实身份变化，另一方正在读取的旧盘口也随即失效。首次核实原生合约之前收到的行情仅供展示。所选合约下架后，终端等待重新选择或原合约恢复。切换合约、目录或原生身份变化时会清空委托表单，取得新合约的有效盘口后才允许点价。终端单腿委托的预览和重新预览携带所选合约身份。确认提交时，服务端按计划中保留的身份复核当前目录和原生合约。在等待盘口或写前检查时，若已核实目录或原生身份变化，即使之后恢复原值也须重新预览。原有行情接口省略 `candles` 时继续返回完整窗口。可用 `sudo bash install.sh --version v0.70.0` 回退。

持仓资金费独立从原生交易所读取。若 Gate 已有有效的匹配目录，该次原生身份核验也会让旧盘口和预览失效。没有可用目录时仍可显示交易所返回的资金费。

## 当前状态

- 已实现 C1–C4（服务端 + 页面），在 v0.35.0 合并为一次发布（见第 5 节），未实盘。C5 现已接入合约价差，见文末。
- 实现与第 2.3 / 3 节原方案的出入已在对应条目注明（“实现：”）。

## 1 范围

| 本方案（C1–C5） | 后置或不做 |
| --- | --- |
| Gate CrossEx 私有接口客户端：签名、逐字段校验的解析、超时与响应体上限 | — |
| 账户、持仓、挂单、杠杆与风险限额、ADL 排名、手续费率读取；合约目录（约 2 MB，gzip） | 页面填写 API 密钥：本仓库密钥只在 `secrets.json`，由导入或手写配置（同原油、期权） |
| 两腿开仓、平仓（最多 16 腿）、撤单：预览 → 确认，请求编号幂等，逐腿发送，结果未知不重发 | 工作台多实例互斥（`live_owner` 租约）与账户写者（`account-writer`）：改用本仓库的进程锁 |
| 持仓操作：加仓、两腿配平（减少 / 增加 / 指定数量） | 工作台维护接口、总览摘要（`/api/hub/summary`）、跳转 Monitor 按钮 |
| 下单终端：单合约盘口与公开 WS（最多 12 个合约） | 工作台已停用的模拟交易（`engine`、`execution`、`analytics`、`funding.mjs`、`ProfitChart`）不搬 |
| 持仓资金费（各交易所公开接口直读）、持有情景、盈亏拆分、仓位走势 | 导入工作台本地的执行记录与成交缓存：历史订单与成交本就从 Gate 接口读 |
| 飞书：执行确认、完成、结果未知、待人工各一条 | 划转、改杠杆、改保证金模式：工作台也不做，本仓库同样不做 |
| 页面 `#/crossex`：持仓、交易、对冲、订单、设置五栏，照工作台排版 | |
| 从工作台导入 CrossEx 账户（命令行 `--crossex` 与页面勾选） | |

## 2 业务规则（与工作台一致，差异单列）

### 2.1 账户与合约

- 一个 Gate 账户，API 密钥须开 CrossEx 读写权限。账户身份是 Gate UID（`/account/detail`），持仓、挂单里的 `user_id` 须与它一致，不一致整次读取作废。
- 合约 `<交易所>_FUTURE_<币>_USDT`，交易所限 `BINANCE`、`OKX`、`GATE`、`BYBIT`、`KRAKEN`、`HYPERLIQUID`、`DERIBIT`、`LIGHTER`；只用 `business_type=FUTURE`、`state=live`、`delist_time=0` 的合约。币种口径同工作台 `crossexBase`（Kraken 用规范币名，其余用原生币名），跨交易所比较按规范币名（工作台经验 L020、L027）。
- 写操作只有 `POST /crossex/orders` 与 `DELETE /crossex/orders/{id}`。杠杆与风险限额只读，用于开仓前容量检查。

### 2.2 开仓、平仓与撤单

- 预览：强制读一次账户（结果不超过 15 s），开仓最多 2 腿，平仓最多 16 腿；两腿开仓用 IOC 保护限价（盘口价按 `slippageBps` 外推、按价格步长取整）。预览 30 s 有效，记下连接版本、UID、账户状态与设置的指纹。
- 确认：请求编号幂等；重新核对指纹、冲突、上限与杠杆；在一个事务里把执行记为 `PREPARED`。总时限 20 s。
- 逐腿发送：第一腿全部成交才发第二腿，否则第二腿记 `UNSENT`；IOC 成交每 250 ms 查一次，最长 15 s。
- 结果未知（`UNKNOWN`）的订单永不重发，只按订单 `text` 或订单编号对账。
- 撤单：先持久化 `CANCEL_PENDING` 再发。
- 重启恢复：`PREPARED` 改 `UNSENT`，`SENDING` 改 `UNKNOWN`，之后走对账。
- 上限：`notionalPerLeg`、`maxOpen`（对冲组数，按腿数 ×2 计）、`maxTotalNotional`、`cooldownSeconds`、`slippageBps`；`entryPaused` 只停新开仓，平仓与撤单照常。
- 冲突拒绝：有结果未知或进行中的订单；开仓时同合约有挂单或持仓；已成交但持仓还没反映出来（工作台经验 L054）。
- 读取失败：保留上次结果并标“待同步”，在下一次成功读取之前拒绝预览与确认。

### 2.3 与工作台的差异

- 唯一写者：工作台与本服务不协调。切换后须在工作台 CrossEx 设置页断开账户（第 4 节）。本服务用进程锁 `pa-executor-live/gate-crossex/<UID>` 防同机多开，不搬账户写者（`account-writer`）。
  - 实现：运行时整体照搬，`live_owner` 租约表保留（运行时自己建表、续约）；进程锁已保证同账户只有一个进程，所以启动时先删掉上次进程留下的租约，免得等满 60 秒租约过期。
- 硬上限：`config.json` 的 `crossex.limits`（`notionalPerLeg`、`maxOpen`、`maxTotalNotional`）页面与接口不能改。页面设置（`entryPaused`、`slippageBps`、`cooldownSeconds`、每腿默认金额、费率、`minNetBps`）存在 `crossex.sqlite`，保存时不得超过硬上限。
- 数值：工作台用 decimal.js。
  - 实现：没有改写成 `src/decimal.ts`，而是把 decimal.js 10.6.0（工作台锁定版本，MIT）原样放进 `src/vendor/decimal.mjs`，不增加 npm 依赖；运行时的数值逻辑因此与工作台逐位相同。
- 图表：不引入 recharts，沿用本仓库现有的 SVG 图表组件。
- 持有情景随 C5 接入，使用行情监控的资金费机会及所选两腿的价格、费率与手续费。

## 3 架构

- 代码（实现：没有按下面的拆分改写成 TypeScript，而是把工作台 `modules/crossex/server` 的 `live-client.mjs`、`live-runtime.mjs`、`market.mjs`、`terminal-market.mjs`、`clients.mjs`、资金费与金额等文件原样放进 `src/vendor/crossex/`，每个文件头注明来源提交与改动（只改 import 路径、ws 换成本仓 `node-ws.mjs`、行情读取由执行服务直接接入本机合约价差）；TypeScript 侧用 `.d.mts` 声明。下面各条是原方案，规则仍适用）：
  - `src/crossex/client.ts`：Gate 签名（预签名串 `方法\n/api/v4路径\n查询串\nSHA512(请求体)\n时间戳`，HMAC-SHA512 十六进制，头 `KEY`、`Timestamp`、`SIGN`）与逐字段解析，解析规则照搬 `live-client.mjs`，未知枚举、缺字段、UID 不一致一律报错。
  - `src/crossex/runtime.ts`：第 2.2 节的状态机，照搬 `live-runtime.mjs`，测试一并移植。
  - `src/crossex/store.ts`：`<数据目录>/crossex.sqlite`（WAL、`synchronous=FULL`），表同工作台的 `live_cache`、`live_previews`、`live_executions`、`live_orders`、`live_requests`、`live_supplemental`、`live_trades`、`live_account_book` 与 `settings`；不存密钥。
    - 实现：`live_connection` 与 `live_owner` 也在（运行时自己建）。`live_connection` 的 `apiKey` / `apiSecret` 只存标记 `secrets:gate.apiKey` / `secrets:gate.apiSecret`，读回时从 `secrets.json` 取；`encrypt` 遇到其他值（如 Monitor 密码）直接报错。`config()` 返回的 `notionalPerLeg`、`maxOpen`、`maxTotalNotional` 取 min(页面设置, `crossex.limits`)。没有工作台的模拟盘表与 `credentials.key`。
  - `src/crossex/market.ts`、`terminal.ts`、`funding.ts`：合约目录、下单终端盘口、持仓资金费。
  - 服务接线 `src/service/crossex*.ts`；共享文件（`config.ts`、`main.ts`、`http.ts`、`import-workbench.ts`、`App.tsx`、`route-parse.ts`）只追加接线。
- 外部调用（工作台现值）：
  - 单次请求 8 s，单次调用 12 s，响应体上限 8 MB，拒绝重定向；写请求不重试；读请求失败保留缓存并暂停交易，不在本轮重试。
  - 账户轮询链式调度，每轮间隔 5 s 减去本轮耗时（工作台经验 L049）；补充读取（手续费率、杠杆、风险限额、ADL、流水）不早于 30 s 一次；合约目录 300 s 后才重读，按 gzip 取（L068）。
  - 持仓资金费：各交易所公开接口直读，30 s 轮换、最多 4 个并发，遇 418 / 429 冷却 60 s（L023、L077）。
  - 下单终端公开 WS `wss://api.gateio.ws/ws/crossex/public`：最多 12 个合约，25 s 心跳，只在页面打开终端时连接。
- 配置 `config.json` 新增可选 `crossex`：`{ accountUid, credentialVersion, limits: { notionalPerLeg, maxOpen, maxTotalNotional } }`。没有 `crossex` 时服务与现在完全相同（不建客户端、不开循环、页面不显示）。
- 密钥 `secrets.json` 新增可选 `gate`：`{ apiKey, apiSecret }`，同样 600、64 KiB 上限、报错不回显内容。
- 启动：配置了 `crossex` 时取进程锁，再做启动检查（30 s 上限）：读 UID 须等于 `accountUid`，读一次账户、持仓与挂单须解析通过。
  - 实现：启动检查失败（连不上 Gate 或 30 s 内无应答、密钥 UID 不符、密钥已更换而 Gate 有挂单或本地有结果未知的订单、账户被另一进程占用、数据库打不开）只停用 CrossEx，ASTER、原油、期权等照常启动；日志与飞书各说明一次原因（同一原因每次进程启动只发一条飞书，日志只在原因变化时再记），之后每 60 s 后台重试，通过后飞书“CrossEx 已启动”。未启动期间页面仍显示 CrossEx 标签，`/api/crossex/*` 返回 503“CrossEx 未启动：<原因>（每 60 秒重试）”，确认与撤单带 `requestStatus: 'not_submitted'`（没有发出任何请求）；定时摘要与启动通知写明未启动。`config.json` / `secrets.json` 格式错误仍拒绝启动。服务停止时正在进行的启动检查立即放弃。交易权限无法不下单就验证，沿用工作台做法：首次写请求被 403 拒绝时记为“无交易权限”，页面提示。
- 接口（须登录、同源校验，未配置 `crossex` 时 404）：`GET /api/crossex/state`、`GET /api/crossex/instruments`、`GET /api/crossex/market`、`POST /api/crossex/refresh`、`POST /api/crossex/preview`、`POST /api/crossex/open-capacity`、`POST /api/crossex/confirm`、`POST /api/crossex/cancel`、`GET /api/crossex/requests/<编号>`、`PUT /api/crossex/settings`。请求与应答字段同工作台对应接口，只去掉连接管理。
  - 实现：另有 `GET /api/crossex/bootstrap`（`{ now, config, connection, limits }`），`settings` 同时接受 `PUT` 与 `POST`；`state`、`bootstrap`、`settings`、`refresh` 的应答多一个 `limits`（`config.json` 的硬上限）。`state` 的查询参数 `opportunities=0` 不算机会、`funding=1` 在轻量持仓读取中返回所持合约的原生资金费。设置超过硬上限返回 400 “…不能超过服务配置的上限 … （config.json crossex.limits）”；带 `monitorPassword` / `clearMonitorPassword` 返回 400（本机行情源无需密码）。应答不含 csrfToken、`apiKey`、`apiSecret` 与标记，连接视图保留密钥末四位 `keySuffix`（页面显示用）。没有模拟盘、hub 与健康检查接口。运行时的 `AppError` 原样带状态码，`requestStatus: 'not_submitted'` 时 `code` 为 `not_submitted`；其他错误 500 “操作未完成，请检查服务状态”。
- [统一回执查询](trade-requests.md) 使用 `crossex` 域和 `confirm`、`cancel` 操作名。新版页面确认与撤单用 v1 别名和公开原号，委托库在同一事务保存原会话摘要与执行或撤单意图。v1 查询直接读同库的原证据，无需进入交易队列或访问场所。原 `/api/crossex/requests/<编号>` 继续供旧客户端使用。统筹的 CrossEx 服务端增量为 v1 请求使用内部命令键。v0.166.2 的旧查询按公开原号无法读到 v1 私有回执，原订单号仍可用于回滚后的对账与恢复。
- 订单页为每条待核对操作保留原编号，可分别查询。待核对撤单锁定同一 Gate UID、场所和场所订单号，本地跟踪行换号后仍按原号核对。若账户仅因其他订单未决标为不完整，仍可点选并确认不同的活动委托。确认前重读账户和订单，核对原选中的 UID、连接版本、场所订单号及委托内容。账户陈旧、读取或执行锁异常、订单归属不明时暂停发送。开仓、平仓等委托继续等待原请求核对。
- 浏览器发出确认和撤单之前保存原号。v1 编号 POST 后由原号的权威 GET 判断是否结束核对，空应答、代理错误和结果未知都保留原号且只查询；有结果后由用户重新选择后续操作。v0.166.2 留存的单号继续查询原 GET。会话变更后若旧确认的 GET 暂不可读，也可从新鲜账户快照核对同一 UID、连接版本和原号对应的已知执行结果。会话存储同时保存新版多个原号；旧版可显示原有单号，或在没有旧号时显示一条新版待核对记录。重新升级后，每条新版原号恢复为独立查询。记录保存在同一浏览器标签页的会话存储。
- 飞书：执行确认、完成、结果未知、待人工、读取失败超过 5 分钟各一条，同一执行同一状态只发一次，沿用原油的事件表 → 发件箱与 `once` 去重（`once` 记录保留 7 天）；定时摘要加一行 CrossEx 持仓组数、总名义金额与待处理订单数。
  - 实现：去重键 `crossex:<执行编号>:confirmed|unknown|attention|finished` 与 `crossex:read-failure:<开始时刻>`，经通知器新增的 `notifyOnce`；只提 24 小时内有变化的执行，避免 `once` 表 7 天清理后重发已结束的执行。结果未知的订单在核对期间一直更新变化时间，所以若 7 天后仍未核对完，会再提醒一次（约每周一次）。摘要行在定时摘要卡片的固定行之后。
- 页面：顶部“CrossEx”标签（`#/crossex`）只在 `GET /api/crossex/state` 有应答时出现。五栏照工作台：持仓（账户概览、持仓组合、资金费、平仓）、交易（下单终端）、对冲（两腿手动对冲）、订单（挂单与历史、撤单）、设置（只显示账户与硬上限，可改页面设置，不填密钥）。样式从工作台复制，规则见 [frontend.md](frontend.md)《页面开发规则》；读取在 `CrossexPage.tsx` 里链式轮询（`live-loading.ts` 给出各子页的读取路径，`page-activity.ts` 在页面隐藏或离线时暂停；失败保留上次结果并标注、401 提示重新登录）。
- 导入：`install.sh --import-workbench --crossex` 与页面导入面板的“导入 CrossEx 账户”勾选框。
  - 只读工作台 `<数据目录>/modules/crossex/crossex.sqlite` 的 `live_connection`，用同目录 `credentials.key`（32 字节）以 AES-256-GCM 解密；以库属主身份在子进程里读，拒绝符号链接与非普通文件，WAL / `-shm` 规则同原油导入。任何失败只报固定原因，不回显密钥、密文或字段内容。
  - 拒绝并说明：未连接或已断开、记录格式错误、无法解密、没有 UID（“须在工作台重新验证”）、有未结束的执行（不是已完成或已取消）、有结果未知、发送中或撤单中的订单。
    - 实现：执行“未结束”= 该执行有不在 `FILLED`、`CANCELLED`、`FAIL`、`REJECT`、`UNSENT` 之内的订单，或没有任何订单；订单同此口径。另外拒绝：`live_cache` 里有挂单（同工作台断开账户的检查）、记录的 `accountReference` 与解密出的密钥不符、工作台额度本服务不接受。实现文件 `src/service/import-crossex.ts`、`src/crossex/import-writer.ts`，字段与顺序见 [module-import.md](module-import.md) §9。
  - 映射：`accountUid` = 记录的 `accountUid`，`credentialVersion` = `version`，密钥写入 `secrets.json` 的 `gate`；工作台设置写入 `crossex.sqlite` 的 `settings`。
  - `limits` 只在首次创建 `crossex` 时写入，取工作台当前的 `notionalPerLeg`、`maxOpen`、`maxTotalNotional`（使切换前后行为相同），之后由用户在 `config.json` 调整后 `sudo bash install.sh`。已有 `crossex` 时不覆盖；`secrets.json` 已有 `gate` 而没有 `crossex` 时也不覆盖。
  - 工作台模块仍在运行（租约未过期）不拦截，预览提示“导入后在工作台 CrossEx 设置页断开账户”。

## 4 切换与回退

切换：

1. 工作台 CrossEx 页确认没有进行中的执行与待处理订单。
2. 本服务页面导入 CrossEx 账户（或手写配置）→ 服务重启并通过启动检查。
3. 工作台 CrossEx 设置页“断开账户”，此后只在本服务交易。
4. 先只看持仓与订单是否与工作台一致；实盘开平仓待用户当次授权（第 6 节）。

更换密钥：在 `secrets.json` 换 `gate` 密钥时，若 Gate 上仍有挂单或本地有结果未知的订单，运行时拒绝换用新密钥，CrossEx 保持未启动（其他模块照常）。库里只存密钥标记，读取用的总是 `secrets.json` 当前的密钥（同一 UID），所以每次重试都会用新密钥核对本地订单、读 Gate 挂单。恢复：在 Gate 网页撤掉挂单，等结果未知的订单核对完，下一次重试自动启动；也可换回原密钥并 `sudo systemctl restart trading-platform`，在页面撤单后再换。新密钥读取账户、持仓或挂单未完成时另报“暂不能确认可以换用”，核对它的 CrossEx 读取权限与网络。

回退：`sudo bash install.sh --version <接入前的版本>`。回退前在页面确认没有进行中的执行与待处理订单；旧版本拒绝未知配置键，须先从 `config.json` 删掉 `crossex`、从 `secrets.json` 删掉 `gate`。`crossex.sqlite` 不删，旧版本不读它。要回到工作台交易，在工作台设置页重新填密钥连接。

## 5 实施批次

| 批 | 内容 | 风险 | 验证 |
| --- | --- | --- | --- |
| C1 | 只读：客户端（签名、解析、超时）、配置 / 密钥 / 启动检查 / 进程锁、账户轮询与缓存、补充读取、合约目录；三个读接口；页面持仓（只读）、订单（只读）、设置；工作台导入 | R2 | 解析与签名单元测试（移植 `live-client` 用例）；替身 Gate 接口端到端：轮询、读取失败保留缓存、UID 不一致、无 `crossex` 时行为不变；导入器单元测试；浏览器在替身上看三栏与手机宽度 |
| C2 | 交易：预览 → 确认 → 逐腿发送、撤单、上限与冲突、重启恢复、结果未知对账；对冲页、持仓页平仓、订单页撤单；飞书 | R3 | 移植 `live-runtime` 用例（含重启恢复、`UNKNOWN` 不重发、第二腿 `UNSENT`、指纹失效）；替身上浏览器走完开仓、平仓、撤单、结果未知；两路独立审查 |
| C3 | 持仓操作（加仓、配平）、开仓容量面板、下单终端与公开 WS | R3 | 移植 `position-actions`、`open-capacity`、`terminal-market` 用例；独立审查 |
| C4 | 持仓资金费、持有情景、盈亏拆分、仓位走势、账户流水 | R2 | 移植 `position-funding`、`holding-scenario`、`position-metrics` 用例；浏览器看持仓页 |
| C5 | 对冲页价差和资金费机会、持有情景、监控页预填精确合约 | R3 | 本机机会源、目录错配、预览失效、替身页面导入与手机布局 |

每批单独发布；C2、C3 修完两路审查的 P0/P1 后才发布。

实现：运行时整体照搬后 C1–C4 无法拆开验证与发布，合并为一次发布（R3），合并前须有覆盖 C2/C3 交易路径的独立审查。已移植的工作台用例见 `test/crossex/`（只改 import 路径与夹具，每个文件头注明）；`live-runtime`、`open-capacity`、`position-actions-runtime` 也已移植，用 `test/crossex/workbench-store.mjs`（工作台存储的测试用副本）；只依赖工作台账户写者的 23 个 `live-runtime` 用例与 1 个工作台 HTTP 夹具用例跳过。本服务自己的存储、上限截断、租约清理、启动失败降级、写请求标记与导入由 `test/crossex-service.test.ts` 覆盖。

## 6 尚待实测

用户已决定先跳过实盘测试。下列各项只在替身接口上验证过，实盘须用户当次授权：

- 启动检查在真实账户上读 UID、账户、持仓与挂单。
- 最小金额两腿开仓、平仓各一次：IOC 保护价、逐腿成交、持仓回读。
- 撤单与 403（无交易权限）提示。
- 持仓资金费各交易所公开接口的真实返回。

## 7 相关经验（工作台 `LESSONS.md`）

L020（资产身份）、L023 / L077（持仓资金费）、L024（ADL 映射）、L025（流水聚合）、L027（计价币）、L049（链式轮询）、L054（成交已反映到持仓）、L059 / L098（资金费口径）、L068（gzip）。工作台维护接口相关的 L008、L072 本仓库不适用。

## 从行情监控导入合约价差机会

「行情监控 → 合约价差」的价格与资金费机会可从列表或详情带入「CrossEx → 跨所对冲」。CrossEx 用当前目录核对两边交易所、原生合约和统一币种，保留做多、做空方向。新选择清空旧数量与预览，缺少精确合约时会显示原因。对冲页的机会和持有情景使用平台自己的永续合约行情。回退版本为 v0.102.0。

### 行情监控筛选设置的依赖整理（架构 B3，R3）

用户沿用现有的币种屏蔽与现货充提筛选。行情监控、工作台导入助手和机会筛选服务共用设置格式、默认值和校验。行情监控通过 `perpetual-crossex-settings.json` 保存筛选，首次导入从 `perpetual-crossex-settings.import.json` 交接，采用本机修订号 1。CrossEx 从该机会源读取策略，用于价格价差机会的开仓预览和确认前复查。筛选解析错误可能使机会缺失或误入开仓检查，因此按 R3 审查。[共享校验](../src/vendor/perpetual-crossex-config.ts) · [监控存储](../src/monitor/perpetual-crossex-store.ts)

旧版文件缺少币种名单时按空名单读取，旧页面提交未带名单时保留已保存的名单。修订号失配会返回 409，磁盘保存失败会保留最后一次确认的设置。回滚基线为 `v0.159.2`（`2b22c14`），可沿用原数据目录及已保存的筛选设置。`crossex.sqlite` 中的账户交易设置、额度和订单状态继续由 CrossEx 执行模块管理，实盘验证见第 6 节。
