# 可观测性：崩溃兜底、依赖巡检与服务器状态

## 日志证据与检索（2026-12-28，R2，回退 v0.401.0）

协议切换重置序号，无实例标识的来源独立记住上一次成功读取的环。聚合器自身重启没有旧游标，仍可能回灌存活进程的环内消息，不能用页面行数记账。每分钟本地与远端共用信息 1200、问题 240、告警 120 行预算。同级批量超额时优先保留最近行，已采集数只计进入写入缓冲的行。控制面有数据也单独提示主查询失败。时钟回拨越过查询起点会重建分页。合并导出裁剪后按服务端原编号顺序保守续读，时钟错序可能重叠。首行即被挤出时不提供续页编号，应缩小范围重新导出。

行情与 DEX 每次最多读取环内 500 行，按进程实例和序号区分同毫秒的重复消息。没有实例号的旧协议按有界环重读，以序号、时间、级别、链路及全文去重。系统时钟回拨后冷却重算。超出环容量且尚未采集的日志仍须从原服务核查。常用问题列表按问题与告警的两条有序索引流合并，保持游标、数量上限和降序。

运行状态和日志页[记住上次生效的筛选](frontend.md#全平台筛选记忆)，再次进入相对窗口时使用新的时间基准。控制面消息按原序号排序和去重，检索匹配消息与链路编号。起止时间倒置保留上次有效窗口，未提交输入和无效时间都阻止导出。相对时间窗随最近一次成功轮询移动，导出沿用同一窗口。落盘失败提示待写条数。无需库迁移，回退后已漏采的旧记录不会自动恢复。

v0.75.0 起。改动定级 R2（只读与告警，不改交易执行）；会话与登录限速部分属鉴权，按 R3 处理，见 [plan.md](plan.md) 第 7 节的页面会话与登录限速。回滚版本 v0.74.0：读索引在迁移之外建立，旧版照常打开数据库；会话文件旧版认不出时换新，只是需要重新登录。

## 1 崩溃兜底（`src/crash-guard.ts`）

- 交易服务、行情服务、控制面、DEX 价差服务（v0.90.0 起）四个进程都注册 `uncaughtException` 和 `unhandledRejection`。未捕获的错误照旧让进程退出（退出码 1，由 systemd 重启），退出前先往日志写一行 `【<进程>异常退出】…`，带错误摘要和前几帧调用栈。
- 交易服务另在数据目录写 `last-crash.json`（600，先写临时文件再改名）。下次启动读出后在【服务启动】之前发飞书【服务上次异常退出】，写明时间、类型和摘要。异常退出跳过了停止告警，systemd 重启后单看【服务启动】看不出来。
- 标记在报告写进通知队列之后才删除（v0.82.1 起；此前读出即删，队列写入失败时这次崩溃就不再报告）。队列写入失败时启动失败、标记保留，下一次启动再报；报告按进程与崩溃时间去重，标记删不掉时下次启动也不会重复报告。读不懂的标记读时即删除。
- 只记第一次崩溃；处理中再次出错只退出。告警时间按北京时间写。

## 2 依赖巡检（`src/service/health-watch.ts`）

交易服务每 10 秒检查一次它依赖、但不归它运行的部分。问题持续到阈值才发飞书，恢复时发【…恢复】，只有发过告警的才发恢复：

| 对象 | 判据 | 告警阈值 | 持续时重复 |
| --- | --- | --- | --- |
| 行情服务（`trading-platform-market`） | 经套接字读健康信息失败 | 30 秒 | 每 30 分钟 |
| DEX 价差服务（`trading-platform-dex`，未关闭 `"varLighter": false` 且未屏蔽单元时；遗留 `"external"` 折算为 `false`） | 经套接字读 `status` 失败 | 180 秒（一次回测最多让它 120 秒不应答） | 每 30 分钟 |
| 页面控制面（`trading-platform-control`，拆分部署时） | `127.0.0.1:<端口>/api/ready` 3 秒内没有任何 HTTP 应答（该请求经控制面转回本服务，本服务长时间卡住时也会报） | 30 秒 | 每 30 分钟 |
| 永续行情各交易所（采集器运行时） | 状态不是 live（停用的不算） | 2 分钟 | 不重复 |

v0.244.0 前另有「ASTER 用户推送（每个账户）未连接 1 分钟」一项，它只服务配对的 ADL 发现，随配对下线去掉（[pair-removal.md](pair-removal.md)）。

- 行情服务实例号变化时发【行情服务已重启】，计入重启次数。DEX 价差服务同样发重启通知；它上次异常退出的记录（写在它自己的状态目录）经 `status` 带出，执行服务按记录去重发一次【DEX 价差服务上次异常退出】。
- 告警、重复提醒、恢复和重启通知都在写进通知队列之后才算发出（v0.82.1 起）。队列写入失败时状态不变，下一轮（10 秒后）再试，不会因此把首报推迟一个重复周期，也不会把通知失败当成行情服务探测失败；同一问题连续入队失败只在第一次和恢复入队时各记一行日志。恢复通知没入队前问题保持打开；首报入队过的问题发【…恢复】，首报到期却一直没能入队、问题已恢复的发一条【…（已恢复）】补报。只读令牌到期提醒同样在入队成功后才记为已发（v0.244.0 前还有配对的保证金平衡告警）。
- 巡检不影响 `/api/ready` 和副服务器心跳：升级时重启行情或控制面进程不会让交易服务显得不可用。
- 运行状态页 `/api/status` 的 `dependencies` 给出两个进程的最近检查结果和正在进行的问题。

### 2.1 依赖故障时间线（`src/service/dependency-history.ts`）

本次改动定级 R2：只读采集的独立库里只加不改的表，不改主库及各模块状态库结构，也不进入交易、自动恢复或告警消除路径。记录上表已有的行情、DEX、控制面、ASTER 用户推送与永续行情依赖键，不新增交易模块探针。

- 数据目录里的独立文件 `dependency-history.sqlite` 自带 `dependency_events`、`dependency_notices`、`dependency_runs`、`dependency_record_losses` 四张 `CREATE TABLE IF NOT EXISTS` 表及索引。每次故障有稳定的 16 位十六进制事件编号，保存依赖键、标题、脱敏主体、检测起点 `detectedAt`、最近证据时刻与摘要、采样次数、事实恢复时刻 `recoveredAt`、首次恢复与交接前复发次数、关闭原因和通知关联。运行状态页「依赖故障时间线」只读展示这些字段，持续中、已恢复但通知待交接、已恢复、重启后未知、监视已关闭分别标明；持续时长在未知事件上显示“至少”，不把未知区段算作健康或持续故障。
- 进程启动时把上一进程仍未结束的事件标为「未知」，记下该进程最后一次采样到本次启动的未知区段；只有本进程实际观察到恢复才写 `recoveredAt`。若新进程不再监视某些依赖键（例如 `"varLighter": false`、遗留 `"varLighter": "external"` 或屏蔽 DEX 单元时传入 `unwatchedKeys: ['dex']`），启动事务会将该键尚未恢复、且未记录后续正常或接续的遗留未恢复事件幂等收敛为 `end_reason = 'forgotten'`（显示「监视已关闭」），不伪造恢复时刻。若新进程仍看到同一依赖故障，另起事件并以 `priorId`/`continuedBy` 关联；若首次看到正常，只记 `healthySeenAt` 作为恢复时刻的上界，不补写 `recoveredAt`。正常停止与未正常停止在区段中分别注明。
- 启动宽限 30 秒（`STARTUP_GRACE_MS`，小于永续行情 120 秒的告警阈值；v0.244.0 前也小于 ASTER 用户推送的 60 秒）：本服务刚启动时永续行情交易所处于「连接中」且尚未收到消息、也没有错误，这类启动期状态在宽限内不写入时间线，既不接续上一进程的未知事件，也不为每次重启新增短事件；宽限内连上只记 `healthySeenAt`，宽限过后仍未连上才从本进程首次观察时刻起记为故障并接续。宽限只影响时间线记录，内存巡检与告警阈值不变；行情、DEX、控制面探测失败是实际观察到的结果，不设宽限。
- 时刻都取本机墙钟，重启先后按进程在库中登记的顺序判定，不按墙钟排序。若重启前后时钟回拨，新进程启动时刻早于上一进程最后一次采样，未知区段与事件的重启边界仍会标出，但按零长度记在上一进程最后采样处（停机真实时长未知），不出现负长度；时间范围按当前墙钟计算，晚于当前时刻的区段和事件要等时钟追上，或显式给出 `to` 才出现在结果里。持续时长按各自记录的墙钟时刻计算，不小于 0。
- 告警、重复提醒、恢复和恢复补报在成功入队后按通知发件箱 id 关联，分别保存 `queuedAt` 与投递状态 `deliveredAt`、尝试次数和下次重试时刻。投递读取复用 `feishu.ts` 的 `Notifier.delivery`；查不到发件箱记录或读取失败时显示未知，未配置机器人或类别关闭时显示只写日志。通知重试不改事实恢复时刻，也不延长故障持续时长。
- 每轮巡检把内存中的变更合并成一次同步 SQLite 事务，`busy_timeout=200 ms`。写库失败只记日志，待写记录有界保留并在后续轮次重试；内存巡检、告警与交易循环照常。库文件打不开或损坏时只停用时间线，接口如实返回不可用；返回和日志里的原因先经 `redactDiagnostic`，绝对路径只保留文件名。查询读取失败不会触发任何恢复或写操作。
- `GET /api/dependencies/history` 支持 `key`、`range=1h|6h|24h|7d`、毫秒 `from`/`to`、`limit=1–100` 和 `before=<detectedAt>-<事件编号>` 稳定游标分页，按检测起点倒序；`from` 晚于 `to` 时返回 400。只对登录页面会话开放，不在 `READ_TOKEN_ROUTES` 白名单内，路由也再次拒绝只读令牌；未登录 401、令牌 403。账户主体沿用巡检源的脱敏值，证据和投递错误再经 `redactDiagnostic`，不返回凭据或账户完整标识。
- 已结束事件保留 7 天，事件最多 5000 条、通知最多 2 万条、进程运行记录最多 1000 条，每小时按时间与条数清理最旧记录；进行中的故障不因时间或条数上限被清除，其通知也不按 7 天清理，通知超出条数时先清已结束事件的。最新一页每 10 秒刷新，更早记录按需翻页；加载过更早记录后，每次刷新都从第一页末尾重新拉取到已显示的最旧事件（每页 100 条，最多 10 页，超出部分收回为可继续加载），新事件把第一页往后挤时中间的行不丢、不重复，更早部分里持续中的事件也同步更新。
- 零外网预览：`pnpm build:web; node scripts/dev-dependency-history.ts [--port 4745]`，登录后打开 `#/status`，可查看短/长断线、通知重试、恢复待交接和重启未知区段。

**跨重启色带（R2，回退至 `v0.381.1`）**

- 时间范围均分为 60 格，24 小时视图每格 24 分钟。首页的 `bands` 随依赖筛选和时间范围更新。每格按保留的运行起点与最后采样判断覆盖，已结束的运行须覆盖整格，当前运行的最后一格允许采样尚未到达右端。重启空档只影响相交的格子，时钟回拨的零长重启边界仍标为未知。首次运行之前和未采样的时段不推算。
- 明细超过一页时，首页另外读取同一范围、同一依赖的故障时间，按最后记录从新到旧最多取 5001 条。色带按检测起点至恢复时刻或最后故障证据绘制，包含起点在更早页的长故障。后续明细页不带汇总。旧服务没有汇总时，只使用当前运行和已完整刷新的明细。
- 同轮巡检的其他探测还在等待时，色带、明细与筛选都纳入内存里的新记录。按编号替换已更新的事件，合并后再按检测起点和编号分页。较早明细尚未刷新成功时单独标注上次结果的时间，色带仍取最新首页。正常停止时只补写待保存的记录，保持最后一次巡检采样时间，停止时间单独保存。
- 超出保留期、达到条数上限后无法确认完整的早期区间和写入失败期间，保留未知斜纹，已知故障同时标黄。待写队列溢出时保留已入库故障的关闭更新。下一次成功写入会在同一事务中把本次运行丢失记录的最早起点到最晚终点写入 `dependency_record_losses`。每次运行最多一行，覆盖该范围的格子保守标为未知，随运行记录清理，不改变停机区段。故障和缺失区间都包含查询截止时刻。
- “无故障记录”只描述留存记录，不能证明每项依赖始终在线。右侧当前连线来自主机状态。升级前只能沿用库中已有的采样边界，无法追溯旧版未保存的丢弃情况。仅在独立历史库加表，旧版忽略新增表，回退不用迁移数据。告警和交易逻辑不变。

**时间线初版回滚版本 v0.202.0**：旧版不读取这个独立文件，无需迁移主库或配置，回退时也不用处理数据；保留文件供再次升级继续使用，删除 `dependency-history.sqlite`（连同 WAL/SHM）只丢失本时间线历史，不影响巡检、告警和交易。

（v0.244.0 前这里还有 ASTER 配对保证金平衡异常的补报与余额检查，已随配对下线，见 [pair-removal.md](pair-removal.md)。）

普通飞书告警收到 HTTP 成功并且飞书回执里的 `code` 或 `StatusCode` 为整数 `0` 后才记为送达。空正文、网页或缺少有效业务码的应答会留下待发记录，到下次重试时间再投递。飞书触发 HTTP 429 或业务码 `11232`/`11233` 进入限流退避窗口时，出站队列按 `id > lastId` 游标扫描全部到期未发记录执行单次备用通道（Telegram / HTTPS Webhook）兜底判定，并将未过期记录的下次投递时刻推进至退避截止时间待主通道恢复补发，避免 `LIMIT 10` 队头死锁阻塞后续紧急告警兜底。

执行器的待人工事件也发飞书，各发一次：【委托待人工核对】（`operation-mismatch`）、【追价策略身份不一致】（`strategy-identity-mismatch`）、【四腿首腿偏离计划】（`four-leg-deviation`）、【四腿另一任务已暂停】（`four-leg-halted`）。

## 3 服务器状态（`GET /api/host`）

- 页面会话与只读令牌都能读（令牌从 v0.83.0 起，见 [mcp.md](mcp.md) 第 8.3 节）。内容：CPU 占用（两次读取内核计数之差，首次间隔 250 ms 采样，1 秒内的重复读取复用上次结果）、负载、内存与交换区、数据目录和系统盘（同一文件系统时合并为一行）、开机时长；交易服务进程的常驻内存、堆内存、运行时长和事件循环延迟（平均、p99、最大，约每分钟重新统计）；以及服务连线：行情服务（带它的内存与事件循环延迟）、DEX 价差服务（带它的内存与事件循环延迟）、控制面、永续行情、副服务器心跳，各一行，没配置的不列（ASTER 用户推送一行随配对在 v0.244.0 去掉）。
- 只用本机系统调用，不出网，不含路径、主机名和进程号。
- 页面顶栏右侧每 3 秒读一次（页面隐藏时暂停），往返耗时即“本机 → 服务器”的延迟，见 [frontend.md](frontend.md)《顶栏服务器负载与连线》。

Linux 顶栏内存使用率采用同次读取的 `/proc/meminfo` 中的 `MemAvailable`，内核未提供该字段时使用系统空闲内存。页面日志每 250 ms 批量落盘，读取、正常停止和进程退出时同步冲刷。普通日志、问题和告警分别保留最近 4 万、8 千和 2 千行，最长 14 天。系统 journal 保留原始输出。

## 4 读索引（`src/store.ts` 的 `READ_INDEXES`）

`operations` 未结算部分、`jobs.created_at`、`transfers.created_at` 三个索引用 `CREATE INDEX IF NOT EXISTS` 在迁移之后建立（`transfers` 表随 ASTER 配对在 v0.244.0 下线后不再读写，索引照旧建立，见 [executor.md](executor.md)《主库迁移 3、4》），不改结构版本号，回退旧版不会因“数据库版本更新”拒绝启动。README《回滚》里的退回语句不删这几个索引，留着对旧版无影响（要删可执行 `DROP INDEX IF EXISTS read_jobs_created` 等）。启用原生跨所执行时，执行器还会为原生任务的创建时间建立部分索引，供页面按最近成交读取。累计开仓名义金额在事务外按 `total_changes()` 与 `PRAGMA data_version` 缓存，任何已提交的写入（本连接或别的连接）都会让它重算；确认任务的事务内始终重算。

## 5 Node 升级验收

CI 从 `deploy/install.sh` 读取固定 Node，由 `scripts/ci-signal-plan.mjs` 决定是否触发验收。中止信号、运行时验收脚本、固定 Node 版本或 `src/legs/executor.ts` 中的 `DEFAULT_LEG_BUDGETS.leaseTtlMs` 发生变化（或该字段无法严格解析为正整数字面量），或在标签、主线、勾选 `install_full`、显式指定 `signal_runtime_candidate` 时，运行 9 项 GC 守卫，再用回环 HTTP 做 2 轮预热和 6 轮测量，每轮 30 秒；普通未合并分支的手动运行若未改动上述内容则跳过。触发时的默认候选为 `24.22.1`，手动运行 `ci.yml` 可通过 `signal_runtime_candidate` 指定精确版本（留空按变更决定）。运行报告记录提交、源码摘要、Node/undici、成功与中止数、堆增长、事件循环延迟和续租余量。

手动补验沿提交的第一父历史查询各版本标签对应的 GitHub Release，跳过未发布、草稿和预发布版本。找到已公开的正式版后，读取该版及本提交安装器的 Node 固定版，并纳入同一 SHA 主线任务已经安排的版本。发布门禁独立核实公开发布记录，逐版本核对 GC、混合负载和报告上传步骤。无法核实发布记录、版本来源或成功步骤时阻止发布。

## 6 内存治理与运行护栏（v0.229.1 起）

改动定级 R3（涉及 `deploy/*.service` 单元环境变量与多进程 Worker/SQLite 运行时边界，不改交易语义、接口协议与数据库结构版本号）。回滚版本 `v0.227.2`：不新增迁移或配置项，直接回退即可。

- **进程内存硬护栏（`deploy/trading-platform*.service`）**：全部服务单元在 `EnvironmentFile=` 之前默认设置 `MALLOC_ARENA_MAX=2`（抑制 glibc 多 arena 原生堆膨胀）与按进程分级的 `NODE_OPTIONS=--max-old-space-size=...`（执行器原为 384 MiB，本次升至 768 MiB，见 6.3、DEX 512 MB、行情 384 MB、控制面 128 MB、MEV Worker 384 MB）；其中执行器与 MEV Worker 可在 `/etc/trading-platform/environment` 中覆盖，其余 3 个按白名单投影环境文件的服务（控制面、DEX、行情）需通过 systemd drop-in 覆盖。
- **行情进程遥测**：`GET /market/v1/status` 返回 `process: { rss, heapUsed, loopDelayMs }`（20 ms 分辨率、60 秒 p99 窗口），`src/service/health-watch.ts` 读取后随 `GET /api/host` 展示行情服务 RSS 与事件循环 p99 延迟。
- **DEX 进程（`src/varlighter/*`、`src/dex/command-store.ts`）**：WAL 检查点改为懒启动单复用的低堆限制 Worker（`maxOldGenerationSizeMb: 64`，空闲 5 分钟自动退出）；`lead-runtime-worker` 启动前只读检查 `lead_watchers` 是否有 `enabled = 1`，全暂停时不拉起常驻 Worker；查询/录制/领先测速 Worker 均设置 `resourceLimits` 且后台历史查询并发限流 2；`RollingWindow` 压缩阈值降至 256，深度截断上限降至 1000 档，非 Variational 场景流历史窗口缩至 3 分钟；空闲 `tickReader` 5 分钟关闭；Lighter Go WASM 签名器提供 `close()` 并在替换、清理缓存和退出时释放；`trackers`（非活跃上限 48）与 `retainedClaims`（上限 2000，永不驱逐 `rowKey === null` 的纯停发兜底记录）改为有界 LRU。
- **行情进程（`src/var-screener/*`、`src/monitor/perpetual-feed.ts`、`src/vendor/perpetual-metrics-reader.mjs`）**：`var-screener` 24 小时滚动历史改用按需倍增的环形 `Float64Array`，7 天资金费索引改用 stride-4 `Float64Array` 紧凑序列；15 分钟资金费桶落盘后跳过同桶多余的 30 秒全市场扫描（留一次 2 分钟补录，降级路径照常写入）；目录快照带版本号与 `unsupportedUntil` 失效边界避免空转重建；永续外部指标缓存拉取即投影裁剪未用字段；WS 盘口热路径原地更新对象。
- **执行器与控制面（`src/web-assets.ts`、`src/http-public.ts`、`src/control/main.ts`、`src/vendor/perpetual-quality-history.mjs`、`src/eth/http-pool.ts`、各 SQLite store）**：可压缩 JS/CSS 静态资源仅常驻 gzip 副本（非 gzip 客户端按需 `gunzipSync`）；控制面热切换留存的 `previousAssets` 5 分钟后自动释放；永续质量历史改用紧凑 `Float64Array`；以太坊 HTTP 连接池上限由 32 降至 12；各 SQLite 持久连接统一按频次设置 `PRAGMA cache_size`（-256 / -512 / -1024 / -2048）与 `PRAGMA temp_store=FILE`。

### 6.1 监控/行情堆外内存与事件循环二次瘦身（R2，回滚基线 `v0.306.0`）

针对线上 `v0.306.0` 运行态 `executor`（RSS 628 MB / heap 179 MB）与 `market`（RSS 497 MB / heap 99 MB，事件循环 p99 49 ms）的堆外内存与延迟热点做以下只读/缓存/热路径治理（不改交易执行、配置项及 SQLite 结构版本号；注：`executor` 内常驻独立 Worker 线程如 CEX 接针隔离线程的 V8 堆与原生分配会直接计入 `executor` 进程总 RSS，而不计入主线程 `heapUsed`）：

- **行情进程（`src/monitor/perpetual-feed.ts`、`src/market/monitor-data.ts`、`src/market/server.ts`、`src/market/observer-data.ts`）**：
  - `observe()` 大批量脏报价（>256 条）改由 `setImmediate` 每回合发布 1 批（256 条），消除单回合同步序列化数千条报价造成的事件循环 p99 毛刺；目录签名改用无 replacer 浅拷贝 + SHA-256 摘要，释放各所数 MB 常驻目录 JSON 字符串并将 5 分钟全所目录刷新按 2 秒错峰；`server.ts` 合并单次 UTF-8 编码避免 `Buffer.byteLength` + `res.write(string)` 双次编码，单块请求跳过 `Buffer.concat`；`monitor-data.ts` `quotePatches` 仅存储非空 `bookTimes`/`fundingTimes`，`observer-data.ts` 关闭时释放目录快照引用。
- **执行器侧只读缓存与 SQLite 原生内存（`src/monitor/store.ts`、`src/monitor/settlement-store.ts`、`src/monitor/settlement-collector.ts`、`src/monitor/exchanges.ts`、`src/monitor/{oil,goldoil,anthropic,hynix}.ts`、`src/market/ipc.ts`、`src/service/{remote-monitor,service-log,dependency-history}.ts`）**：
  - `monitor/store.ts`、`service-log.ts`、`dependency-history.ts`、`settlement-store.ts` 补齐预编译语句复用与 `PRAGMA journal_size_limit=4194304`；`settlement-store.ts` 补设 `PRAGMA temp_store=FILE` 并将 `cache_size` 收口至 `-2048`（2 MB），空闲 `TRUNCATE` 检查点后恢复本库 `busy_timeout=25 ms`；`notify.sqlite` 与 `notify-monitor.sqlite` 全部连接亦统一设置 `PRAGMA journal_size_limit=4194304` 并复用既有轮询周期每 10 分钟执行 `PASSIVE` WAL 检查点，消除每次读写重建 `StatementSync` 产生的原生 C 堆抖动与 WAL 膨胀。
  - `settlement-collector.ts` 默认整月展开 LRU `cacheLimit` 由 500 降至 128 并于停机清空内部状态表；`oil`/`goldoil`/`anthropic`/`hynix` 在 K 线更新及停机时立即清空旧窗口缓存 `windows`；`exchanges.ts` 与 `remote-monitor.ts` 按过期边界清理 `cache`/`histories`/`historyFailures`/`retries`/`assets`；`ipc.ts` 单块 NDJSON 帧跳过 `Buffer.concat`、跨块小半帧独立拷贝避免钉住整块 64 KB 读缓冲、订阅流改用显式释放的 `raceAbort`。
- **回滚**：零配置与数据库结构变更，直接执行 `sudo bash install.sh --version v0.306.0` 回滚。回归测试见 [oil-funding-guard-and-mem.test.ts](../test/oil-funding-guard-and-mem.test.ts)。

### 6.2 常驻内存优化（2026-12-18，回滚基线 `v0.319.0`）

- 执行器接针 Worker 的退出等待按 [接针模块](archive/cex-wick.md) 的 R3 边界处理。行情服务的 Var 点差环形缓存和资金费历史索引、执行器的跨所资金费单腿索引按 R2 处理。
- [共享历史索引](../src/core/compact-history.ts)供 [Var 筛选](var-screener.md) 与 [跨所资金费](funding-arb.md) 使用。15 分钟桶号和百万分位费率逐值校验，无法精确还原时整条序列回到双精度。按窗口和清理间隔规划容量，允许继续扩容。两处 SQLite 恢复使用固定列序的数组，直接复用最后一行的主键，减少逐行分配。保留无效行的游标推进和原始批量。
- 不改 SQLite 结构或数据、配置、历史窗口、报价频率、订阅和交易判断。观察升级效果时要对齐服务运行时长、启用模块和历史样本数。数组占用已包含在进程 RSS 内，不能与 RSS 相加。回退无需重建数据库。

离线复测使用同一版 [measure-runtime-memory.ts](../scripts/measure-runtime-memory.ts)，分别在待比较的源码上运行。每个场景开启独立进程，只用临时 SQLite、替身 Worker 和合成报价。建议交替运行三轮并取中位数。

```powershell
node --expose-gc scripts/measure-runtime-memory.ts worker
node --expose-gc scripts/measure-runtime-memory.ts market
node --expose-gc scripts/measure-runtime-memory.ts executor
node --expose-gc scripts/measure-runtime-memory.ts ring
```

`worker` 预热后加速 86,400 次心跳，比较退出前的 `heapUsed` 增量。其余场景比较 1,000 条序列的 `arrayBuffers` 增量与结果摘要，`ring` 每条 1,440 点，两个恢复场景每条 673 桶。恢复时每 2 毫秒尝试注入一次报价，检查每次回调后的价格与来源时间。`gapP99Ms` 含系统计时器调度与事件循环等待，`tickP99Ms` 只计替身消息到本地行情读取的处理耗时，两者均不代表真实交易所延迟。`--expose-gc` 只用于本地测量。

### 6.3 执行器堆与四服务 CPU、GC 历史（2026-12-24，R3）

- 交付范围为执行器、行情、DEX、控制面四个常驻服务。仅 `deploy/trading-platform.service` 将默认老生代从 384 调至 768 MiB，保留现有环境覆盖。更新涉及组件重启，需由运维安排无在途交易的维护窗口。独立远程 MEV 节点、外部进程、交易逻辑、风控、账户、鉴权、业务库和采集频率保持原状。
- `src/core/` 采集进程累计 CPU 与主 V8 实例 GC，`src/market/server.ts`、`src/dex/{server,protocol}.ts` 沿用私有状态通道，`src/control/main.ts` 仅在回环就绪探测转入私有套接字时附带本进程计数。经 `src/http.ts`、`src/service/{main,health-watch,obs-wiring,metrics-history}.ts` 传递。通过本轮就绪请求的随机标识关联控制面计数，繁忙或旧版未回传时留空。就绪响应不变，采样不能影响可用判据。只在原有登录会话的历史接口展示，不扩展只读令牌权限。
- 运行状态 `web/src/operations/MetricsTrendPanel.tsx` 与趋势模型沿用 SVG、1h/6h/24h/7d、本页选择状态和原轮询。独立两图按进程对照，横轴为时间，纵轴为 CPU 单核百分比或 GC 指标。上限 240 个时间点，缺数断线。桌面与手机检查键盘、触摸、陈旧和空态。每分钟按进程单调时钟差分，CPU 可高于 100%，GC 统计次数、大回收次数、耗时与时间占比，后者不能当作 GC 工作线程 CPU。重启、陈旧、倒退、旧进程缺值均留空。
- 从长期驻留的行情投影、读缓存和观测查询检查对象保留，按实测优化。对照上一版以相同输入验证结果和耗时、CPU 时间、内存占用，分项记录 5 倍目标。服务端真实峰值需更新后同负载复核。
- `metrics_runtime` 以时间和服务为主键。CPU 取 `process.cpuUsage()` 用户与内核微秒增量除以实际区间毫秒数再除 10。GC 取 `PerformanceObserver` 的 minor 和 major 事件，不重复计增量步骤和弱回调。每个桶保留 CPU 与 GC 占比的各自峰值，GC 毫秒数和大小回收次数仅加总有效观测。短于 30 秒或长于 90 秒的间隔留空，长区间各进程峰值可能不同步。只保留首尾、近期告警所需的原始行和图表聚合点，避免 7 天全量复制。
- `node scripts/measure-runtime-gc.mjs 384` 与 `node scripts/measure-runtime-gc.mjs 768` 在当前工作目录的源码上对比筛选读和结算覆盖校验，比较不同版本时用同一个脚本绝对路径。在隔离进程统计耗时、CPU 时间、V8 GC 追踪的分配量和强制回收后 RSS。`node --expose-gc --max-old-space-size=768 scripts/measure-runtime-gc.mjs soak` 连续十轮核对保留量。离线合成数据，不能代表生产整机提升。
- 采集不可用降级为空，故障不影响交易。复用独立指标库事务，附表随原始采样裁剪；写入失败沿用原告警。回滚至 `v0.365.1`，旧版忽略附表，无需改数据。覆盖重复安装、进程重启、探测失败、回滚、历史缺口、写失败和浏览器验收。

## 7 时序指标持久化趋势与跨四服务日志检索/链路追踪（R2，回滚基线 `v0.310.0`）

本次改动定级 **R2**（纯观测采样、独立只读库、日志检索与展示，不改交易执行、鉴权边界、主库结构或 `deploy/` 单元配置）。回滚基线 **`v0.310.0`**：新增独立库 `metrics-history.sqlite` 且 `logs.sqlite` 仅追加两个可空列（`source`、`trace_id`），旧版 `v0.310.0`（及 `v0.307.1` 起各版本）打开原库和继续写入均零崩溃，无需任何手工迁移。

### 7.1 持久化时序指标库与趋势预警（`src/service/metrics-history.ts`）

- **独立库与内存/磁盘护栏**：数据目录独立文件 `metrics-history.sqlite`（`CREATE TABLE IF NOT EXISTS metrics_samples`），开启 `WAL`、`PRAGMA journal_size_limit=4194304`、`PRAGMA cache_size=-512`、`PRAGMA temp_store=FILE`、`busy_timeout=200 ms`。保留 7 天（`METRICS_RETENTION_MS`）与最多 12,000 条样本，每小时有界裁剪；坏库或打不开时降级返回 `available: false`（错误信息经 `metricsOpenError` 脱敏，仅保留文件名，绝不暴露目录路径、主机名或凭据），不影响实时状态与交易循环。
- **每 60 秒采样落盘**：
  - 宿主机 CPU、内存占用与可用内存、磁盘占用（复用 `src/host-status.ts`）；
  - `executor`、`market`、`dex` 进程常驻内存 RSS、堆内存与事件循环 p99 延迟（分别取自本机 `host-status` 与 `health-watch` 探测快照）；
  - 交易所 REST 429/403 限流与错误增量计数（`createRestTelemetryTracker` 监听运行日志与显式计数，按场所枚举聚合，不存原文或 URL）；
  - 永续行情 WS 断线重连增量与在线交易所数（取自 `perpetual.status()`，重启归零时单调保护不出现负增量）；
  - 数据目录 SQLite 总占用和各库大小。异步只扫目录第一层，将 `-wal` 和 `-shm` 归入同名主库，只返回文件名。
- **趋势预警与接口**：按原始 1 分钟样本的固定近期窗（RSS / 事件循环 p99 / 429 与 403 取近 5 分钟，永续 WS 重连取近 10 分钟，仅 SQLite 净增长按查询区间首尾计算）生成确定性预警，确保切至 `24h`/`7d` 降采样大窗口时口径一致、不因降采样桶放大导致误报；`GET /api/metrics/history?range=1h|6h|24h|7d` 仅对登录页面会话开放（不在 `READ_TOKEN_ROUTES`，路由再次校验 `access === 'session'`，只读令牌一律 403），图表曲线按最多 240 桶保峰降采样（水位取 `max`、计数增量取 `sum`），防 OOM 且不抹平毛刺。
- **运行状态页趋势面板**位于 `web/src/operations/MetricsTrendPanel.tsx` 和 `web/src/operations/metrics-trend.css`。在 `#/status` 选择 1 小时、6 小时、24 小时或 7 天查看六张 SVG 图。指针、触摸或方向键可以读取图例数值。

#### 内存对照与分库增长（R2，回滚版本 `v0.318.2`）

进程内存图默认显示执行器，可切换至行情、DEX 或全部进程的 RSS。单进程实线为 RSS，虚线为主线程已用 JS 堆，单位 MiB。RSS 覆盖进程内所有线程，两条线的差值也包含其他线程的堆。长区间两条线各自取桶内峰值，峰值时刻可能不同。曲线缺测处断开，孤立样本用圆点标记。服务器可用内存卡取最后一次原始采样。面板标出实际采样起止时间、样本数和聚合间隔。离线、后台暂停、等待恢复响应或采样年龄超过两个周期时标明历史结果，隐藏绿色提示。采样年龄包括服务端查询时的延迟和浏览器收到响应后的经过时间。

`src/service/obs-wiring.ts` 和 `src/service/metrics-history.ts` 仅记录成功且时间在最近 60 秒内的主机、行情和 DEX 快照。未来时间或过期读数留空。内存告警只看近 5 分钟末尾最多 5 个原始样本，逐点匹配主机余量和进程 RSS，至少 3 次符合对应条件才触发。

- 后台循环的“最近循环成功”是巡检时间。页面会话的 `/api/status` 通过未终结任务索引读取 `inFlightJobs`，仅在两腿任务循环下显示。空轮仍然更新成功时间，在途为 0。旧服务缺字段或计数失败时显示未知。历史清理不展示在途数。
- 事件循环 p99 按最近五个原始分钟点去掉缺值后判断。至少三点时，两次达到 120 ms 或中位数达到 120 ms 触发严重告警，三次达到 50 ms 或中位数达到 50 ms 触发警告。不足三点只按中位数判断。文案分别给出命中次数或达到阈值的中位数。RSS 告警的中位数只统计命中样本。执行器内存分项和历史恢复进度见[只读 MCP](mcp.md#采样工具的读法)。
- 可用内存 ≤512 MiB，或可用比例 ≤10% 且可用内存 ≤2 GiB，判为余量偏低。服务器独立告警，≤256 MiB 触发严重告警。
- 执行器、行情进程的 RSS 警告线和严重线为 320/450 MiB，DEX 为 440/560 MiB。服务器余量偏低时按原线分级，余量充足时仅达到严重线才提示警告。缺少可用内存或无法判断余量时仍按原线分级，并在提示里说明。

`src/service/metrics-sqlite.ts` 最多扫描 512 个匹配的常规文件（含 WAL、SHM），主文件名限 120 个字母、数字、点、下划线或连字符。扫描失败或超过上限时本轮 SQLite 指标记为未知，其他进程指标照常写入。查询只读取实际首尾两次采样的明细，保留旧接口 `latest.sqliteTop` 前五名。

- `latest.sqliteByFile` 按同名库列出起始、最新占用与净增，默认按净增降序，可按最新占用排序。文件清单完整时新库从零计算，消失的库末值为零。旧版仅记录前五名，清单合计小于总量时只比较两端都能确认的值。缺测或只有一次采样时净增显示为“—”。占用含日志文件波动。
- `sqlite-total` 只看末次总占用，达到 2 GiB 触发严重告警。`sqlite-growth` 只看区间净增，达到 128 MiB 或至少 32 MiB 且增长 ≥30% 时警告，达到 512 MiB 时严重。两项可以同时出现。
- 独立指标库原列 `sqlite_top_json` 仍只保存前五名，避免旧版回滚后一次读取七天全部文件清单。新增附表 `metrics_sqlite_extra` 在同一事务记录其余文件，随主样本级联删除。触发器 `metrics_replace_inventory` 在同时间戳改写前五名时清除上次明细。回滚至 `v0.318.2` 可继续读取、写入原指标库，新采样只保留前五名，无需迁移或改配置。观测调整不改变服务启动参数、执行逻辑、巡检通知或登录权限。

### 7.2 跨四服务日志检索与 Trace 链路串联（`src/core/log-ring.ts`、`src/service/service-log.ts`、`src/service/log-aggregator.ts`、`src/service/obs-wiring.ts`）

- **向后兼容表结构**：`logs.sqlite` 启动时通过 `PRAGMA table_info(lines)` 检测并按需追加可空列 `source`（`executor|market|dex|control|mev-worker`，旧行 `NULL` 读取为 `executor`）与 `trace_id`（自动从日志文本抽取 `requestId`/`jobId`/`orderId`/`cloid`/版本化请求号/UUID 或接收结构化字段），并建 `lines_source`、`lines_trace` 索引；`mev-remote:` / `[mev-worker]` 行自动归类至 `mev-worker`。
- **四进程隔离与平滑降级**：共享层 `src/core/log-ring.ts`（0 外部依赖）为 `market`（`GET /market/v1/logs`）、`dex`（`GET /dex/v1/logs`）与 `control`（`GET /api/logs/control`，由执行面验证 Host、执行器构建版本与页面会话后回写 `x-trading-platform-control: 1` 交接给控制面返回 `available: true` 及环形缓冲，单进程模式返回 `available: false`）提供有界内存环形缓冲。执行面通过 `marketLogs` / `dexLogs` 仅经既有私有协议读取，绝不导入 `src/varlighter/` 或 `src/mev-worker/` 运行时（由 `test/architecture.test.ts` 与 `deploy/component-digests.mjs` 守卫）；单次拉取严格限时 2 秒（复用 `anySignal` 守 L206），旧版子进程返回 404 时平滑降级为 `unsupported`，检测到远端 `instance` 重启变更时复用同一超时信号立即按 `since=0` 补拉避免跳过启动初期日志，按 `(source, instance, seq)` 与有界指纹去重入库。
- **升级 `GET /api/logs` 与安全导出**：
  - 对只读令牌 100% 保持既有 `READ_TOKEN_ROUTES` 白名单（仅允许 `before`、`limit`）与 4 字段脱敏投影（`{ id, at, level, text }`），传 `q`/`source`/`from`/`to`/`traceId`/`format`/`filter` 一律 403；
  - 页面会话新增 `filter=all|problems`、`q`（安全有界 `instr(lower(...))` 关键词检索，上限 120 字，无 LIKE 通配符注入）、`source`、`from`/`to`（毫秒时间窗）、`traceId`（按请求号/任务号/订单号跨进程串联）与 `format=json|csv`（CSV 与 JSON 均强制实施 2,000 行与 2 MiB 双上限防 OOM）；
  - CSV 导出强制中和公式注入（前导 `=`、`+`、`-`、`@`、`\t`、`\r` 及前导空格后公式字符一律加 `'` 并按 RFC 4180 转义引用，内嵌换行折叠为空格防伪造新行）。
- **日志页升级（`web/src/LogsPage.tsx`、`web/src/logs-page.css`）**：随 `LogsPage` 懒加载独立 CSS（`index.css` 0 增量、0 内联 `style=`），在登录会话下同步拉取 `GET /api/logs/control`（独立控制面部署返回 `available: true` 时平滑合并到进程状态条、检索列表、Trace 链路与 CSV/JSON 导出；单进程或旧版平滑降级），提供进程来源筛选、关键词搜索、时间预设与自定义起止窗、点击/输入 `traceId` 一键进入按时间正序与相对耗时标注的「Trace 跨进程链路视图」及 CSV/JSON 导出按钮。
- **验证**：单元测试见 [metrics-and-logs.test.ts](../test/metrics-and-logs.test.ts) 与 [logs.test.ts](../test/logs.test.ts)；双视口（1280 / 390）浏览器验收见 [observability-logs.test.mjs](../web/browser/observability-logs.test.mjs)。
