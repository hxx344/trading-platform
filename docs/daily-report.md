# AI 每日汇报（复用无头 `agy`、独立飞书日报机器人与净值日变动）

## 除息已实现盈亏（R2，#256）

日报和绩效归因共用除息持仓与逐腿费用汇总。仅汇总状态视图可见的平仓记录，标明样本范围。实盘已平仓显示毛额和已扣手续费的净额，成交费用不完整则净额未知。未平仓的调仓或部分平仓仅列累计已实现毛额，模拟仓单列。静态预计收益不并入任何已实现或净额。机会列表在资金费周期不明、报价缺失或过期时将预计收益率留空。旧版混合口径不与新版做日差，历史读取与重发只列原金额并标示净额未知，不改写原始事实。涉及 src/service/analytics、daily-report-wiring 和日报采集、快照、提示与卡片测试，不改变交易和归档格式。可回退 v0.358.0。

2026-12-08 实施。定级 **R3**（新增独立飞书日报机器人凭据文件、会话专属路由、全平台聚合摘要脱敏防泄密边界、公共 `agy` 无头运行器与独立 SQLite 库）。回滚版本为 **`v0.210.0`**（`sudo bash install.sh --version v0.210.0`）。

## 1 变更前对齐（R3 四项）

**要改变的用户可见行为**

- 侧栏「总览与资产」工作区新增常驻页面「AI 每日汇报」（`#/daily-report`）。
- 复用期权 AI 底层的服务器无头 `agy` 运行器与已登录账号；默认每天 **12:00（UTC+8）** 触发口径（定时开关默认关闭，支持页面一键开启、微调触发时间与模型参数、手动「立即生成」及按 `runId`「中止生成」）。
- 页面内置「独立飞书日报机器人」配置面板（Webhook URL + 可选签名密钥 Secret，支持「发送测试卡片」「移除机器人」），**绝不复用** `secrets.json` 中的告警机器人 `feishu` 或定时摘要机器人 `feishuScheduled`。
- 每日汇报聚合全平台已启用模块的只读快照，包含**资产账本总净值日变动**（服务端直出精确 KPI）、系统健康与 24h 问题日志聚类、ASTER/原油/海力士/金油/原生跨所/期权/Aster 接针/DEX 价差/MEV/Apyx/资金费组合等策略摘要、行情与资金费机会及 EQN 快讯，附带昨日对比（Delta）与行动建议，推送为飞书卡片 2.0 并在页面留档查看历史与重发。

**影响面**

- **公共抽离**：`src/ai/agy-runner.ts` 抽离自 `src/options/ai-runner.ts`，新增进程级单槽 FIFO 互斥闸门 `createAiExecutionGate` / `withAiExecutionGate`；`src/options/ai-runner.ts` 保留兼容重导出；`src/options/ai-schema.ts`、`src/service/config.ts`、`src/service/feishu.ts`、`src/service/observer-modules.ts`、`src/runtime.ts` 做小幅只读/中止扩展。
- **后端新增**：`src/daily-report/{schema,robot-store,store,collector,prompt,card,service,http,module}.ts` 与 `src/service/daily-report-wiring.ts`，挂载至 `src/service/executor-modules.ts`、`src/service/main.ts`（仅运行在 `executor` 进程，不导入 `src/varlighter/`）。
- **数据目录新增**：`daily-report.sqlite`（独立库）、`daily-report-robot.json`（`0o600` 独立机器人凭据）、`daily-report-work/`（`0o700` 隔离工作目录）。
- **前端新增/改动**：`web/src/{DailyReportPage.tsx,daily-report-form.ts,daily-report-types.ts,daily-report.css}`（懒加载独立样式表），接入 `route-parse.ts`、`workspace-nav.ts`、`App.tsx`。
- **不动的部分**：`config.json`、`secrets.json`、`deploy/install.sh`、`src/control/`、`src/market/`、`src/dex/`、`executor-live.sqlite`、`options.sqlite`。

**失败时会怎样、怎么回退**

- 单模块采集超时（默认 3 秒、DEX 摘要 5 秒、跨所持仓 5.5 秒、总采集上限 8 秒）或失败：仅该采集源标为 `unavailable`/`degraded`，其余模块照常生成汇报，绝不阻塞交易主循环。
- `daily-report.sqlite` 不可打开或写库失败：降级为 503 与页面提示，异常全程隔离不产生 `unhandledRejection`。
- 独立日报机器人未配置或飞书发送失败：日报仍落库留档（标 `skipped` 或 `failed`），页面提供「重发到飞书」按钮，绝不降级发往告警或定时摘要机器人。
- `agy` 凭据过期：自动暂停定时汇报、页面展示 `sudo -u trading-platform HOME=/var/lib/trading-platform agy acp --login` 恢复指引、按 `episode` 单轮去重发一条系统告警；重新登录后手动生成一次即自动恢复。
- **回滚**：执行 `sudo bash install.sh --version v0.210.0`，无需迁移配置或数据库；旧版本不读 `daily-report.sqlite` 与 `daily-report-robot.json`（如需清理机器人凭据可手动删除该文件）。

**本期不做（登记）**

- 不向只读 MCP 令牌开放 `/api/daily-report*`（因日报核心包含资产账本总净值日变动，严守 `docs/mcp.md` 第 9 节与 `test/read-token.test.ts` 的净值隔离边界）。
- 不赋予无头 `agy` 任何工具调用、文件读写或交易执行权限（严格保持 `--mode plan --sandbox --settings '{"toolPermission":"strict"}'`）。
- 不做飞书卡片反向交互回调，不改动 `secrets.json` 或 `install.sh`。

## 2 公共无头 `agy` 运行器与跨模块互斥

- `src/ai/agy-runner.ts` 统一承载 `createAgyCliRunner`、`buildSafeChildEnv`、`parseAgyStreamResult`、`isAuthExpiredMessage` 与环境变量 `TP_AI_BIN`/`TP_AI_HOME`（未设时回退 `TP_OPTIONS_AI_BIN`/`TP_OPTIONS_AI_HOME`）。
- `src/service/main.ts` 创建单个进程级 `createAiExecutionGate()`，通过 `withAiExecutionGate` 同时包装期权 AI 与每日汇报两个运行器：双方保留各自独立的 `0o700` 工作目录（`options-ai-work` / `daily-report-work`），排队期间响应 `AbortSignal` 与总壁钟超时，避免并发争抢同一 `agy` 登录态。

### 父进程退出后仍有后代占用输出管道（#282，R3）

- 日报与期权 AI 共用的 `src/ai/agy-runner.ts` 在取消、超时或输出超限后，即使父进程已退出，仍清理管道并在 Linux 终止本次运行的独立进程组。正常完成仍等管道关闭后再解析末尾结果。Windows 在父进程已退出时只保证本端管道有界关闭，无法保证任意脱离的后代都会退出。
- 从中止开始，预留 3 秒退出时间，再强制终止并关闭管道。若仍未收到关闭事件，最多再等 1.5 秒就返回最初的失败原因。执行服务单元 `deploy/trading-platform.service` 设置 `TimeoutStopSec=30`。应用停服时，日报先中止生成，模块关闭后才释放写入租约。
- `test/agy-shutdown.test.ts` 用离线进程树、临时日报库和执行器替身核对超时、停服、重复中止和关停顺序。不更改执行器租约、模型权限、凭据传递或日报格式。回退至 `v0.381.0` 无需迁移数据，旧版本仍可能等待后代关闭管道。

## 3 独立飞书日报机器人（`daily-report-robot.json`）

- 校验复用 `src/service/config.ts` 导出的 `FEISHU_HOOK`（仅放行 `open.feishu.cn` / `open.larksuite.com` 自定义机器人 Webhook，防 SSRF）与 `FEISHU_SECRET_RE`。
- `wx` + `0o600` 临时文件、`fsync`、`rename` 原子写入，并通过进程内串行队列消除 `save()` 与 `remove()` 并发竞态；每次读取/保存/发送/测试前均用 `lstatSync` 拒绝符号链接并校验磁盘文件身份 `dev:ino:mode:mtimeNs:size` 及 POSIX `mode & 0o077n`（L207），外部删文件立即吊销；`remove()` 经串行队列执行幂等异步 `unlink`（忽略 `ENOENT`）。
- 视图、日志与错误只返回脱敏后的 `webhookMasked`（域名 + `****后4位`）与 `hasSecret` 布尔值，绝不回显完整 Webhook 或 Secret。

## 4 资产账本净值日变动与双重脱敏边界

- **净值口径**：服务端只读读取 `asset.state()`、`asset.ledger()`、`asset.dailyChanges()`（走 `reader.snapshot()` 单只读事务，零外网请求），采用 UTC+8 自然日与 12:00 UTC+8 日报对齐。页面与飞书卡片顶部的总净值、日变动、持有/出金、已知资金流、已知持仓贡献与未解释差额全部直接绑定随日报落库的 `facts.netWorth`；若最新快照非今日（`staleSnapshot`）、跨日（`gapDays > 1`）或含缺失估值（`partial`）均显式标出，严禁把 `unexplained` 命名为交易收益。
- **全平台采集与双重脱敏**：`src/daily-report/collector.ts` 并发采集系统健康/问题日志（折叠常规升级启停通知、严格保留故障类日志）、资产与持仓缓存（`wait: true, waitMs: 4500`，排除 `unsupported` 范围误计异常）、ASTER、原油/海力士（保留跨所抵消 `crossOffsets` 明细、按 `status` 分支投影）/金油/原生跨所、期权与 Deribit IV、Aster 接针、DEX 价差（优先 `dex.forward.page` 轻量只读路由 `GET report-summary`，兼容旧版 404 回退 4 路，均 `noFetch: true`）、MEV、Apyx（`touch: false`）、资金费组合、行情监控（区分交易所全部 live 与真实断流）/Var 筛选与 EQN 快讯。所有快照先经显式字段投影，再经每轮随机密钥 `createRedactor(randomBytes(32))` 统一脱敏；日志与快讯包裹在每轮随机 `nonce` 不可信边界内；发送前再由 `assertNoSecretLeak` 拦截任何意外残留的飞书 Webhook、`tpr_` 令牌、PEM 私钥或 64 位十六进制私钥；总提示词按 5 档分级裁剪控制在 44 KiB 目标内（远低于 96 KiB 上限）。

## 5 定时调度、昨日记忆与飞书卡片 2.0

- **UTC+8 定点调度**：默认每天 12:00 UTC+8，每 15 秒巡检一次；服务启动 90 秒预热期内不抢跑；同日成功后记录 `lastScheduledDate` 防重发；错过超过 2 小时宽限窗不再补跑（顺延次日）；定时失败后按 5 分钟退避最多自动重试 1 次。
- **昨日对比记忆**：`daily-report.sqlite` 的 `dr_memory`（<= 8 KiB）保存近 7 日净值/评级简表与上一份日报的未结风险/待办动作，供下次生成做 Delta 对比。
- **飞书卡片 2.0**：`src/daily-report/card.ts` 严格限制在 `17,400` 字节以内（低于飞书 20 KB 上限），顶部渲染精确净值 KPI 双栏卡，异常模块优先排在前面，超预算时自动折叠次要模块并引导至页面查看完整归档。

## 6 会话专属接口（只读令牌一律 403）

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/daily-report` | 页面完整视图（状态、设置、脱敏机器人状态、最新日报、近期归档列表、运行日志与昨日记忆） |
| `GET /api/daily-report/reports/<id>` | 读取指定历史日报完整详情 |
| `POST /api/daily-report/run` | 手动触发一次每日汇报（单飞互斥、15 秒冷却） |
| `POST /api/daily-report/cancel` | 按 `runId` 中止正在运行的每日汇报 |
| `POST /api/daily-report/settings` | 保存定时时间、开关与模型设置（`expectedRevision` 乐观锁） |
| `POST /api/daily-report/robot` | 保存或更新独立飞书日报机器人 Webhook 与可选签名密钥 |
| `POST /api/daily-report/robot/test` | 向独立飞书日报机器人发送连通性测试卡片 |
| `POST /api/daily-report/robot/remove` | 移除独立飞书日报机器人配置文件 |
| `POST /api/daily-report/reports/<id>/resend` | 将指定已归档日报重新推送至独立飞书日报机器人 |

## DEX 采集失败（#164，R2）

未配置 DEX 转发时来源记为未启用。已配置且摘要读取失败、摘要为空或旧版接口全部不可用时，日报计入已启用和不可用来源，只保留固定错误说明。仅摘要接口返回 404 时查询旧版四路接口。回退到 v0.269.2 不涉及数据迁移，历史日报不改写。

## 7 极简增量简报与多日防复读降噪（v0.286.0，R2，回滚版本 `v0.285.0`）

为解决连续阅读多日后因篇幅冗余、重复数字、常规模块打卡和“狼来了”式重复待办带来的疲劳，对日报管线做增量简报改版（不接入新模块、不动安全边界/机器人凭据/DDL/配置格式）：

- **服务端确定性数值增量与防复读追踪（`src/daily-report/delta.ts`）**：
  - `extractMetricsSnapshot` 从已脱敏的采集载荷提取各模块结构化数值基线（兼容真实与桩形态的 Bybit `greeks.totals.*`、原油 `pnl.totals.{realized,funding,fee}` 等），落盘于 `dr_memory` 的 `metricsSnapshot` 与 `prevDayMetricsSnapshot`（同日重跑保持跨日基线不自吞）。
  - `extractCurrentIssues` 按固定 `issueKey` 识别真实故障（跳过未配置、跨所抵消 `offsetBalanced`、`unsupported` 作用域、`all_live` 永续与常规启停日志），结合 `trackedItems` 计算 `newIssues`、`worsenedIssues`（级别或规模上升）、`resolvedIssues` 与 `ongoingStableIssues`（持续存在且无恶化，记录 `firstSeenDate` / `daysOpen` / `remindCount` 并提示自动降噪，防止隔日反复弹出）。
  - AI 自拟待办按 `issueKey` 或中文/英文字符二元组 Jaccard `>= 0.65` 去重；未再提及的待办自 `lastSeenDate` 起进入 3 日冷却窗（`cooldownUntilDate`），避免同建议反复刷屏。
  - `store.ts` 的 `loadMemory` 向后兼容旧版记忆 JSON，`sanitizeSnapshot` 仅放行白名单子块，`fitMemory` 按 5 档优先级严格控制在 `8 KiB` 内并优先保住净值基线与活跃系统异常。
- **提示词与输出契约（`src/daily-report/schema.ts`、`src/daily-report/prompt.ts`）**：
  - `prompt.ts` 在净值块之后、不可裁剪的高优区注入 `## 今日确定性数值变动与追踪事项（服务端计算）`，明确今日是否为静默平稳日，并划分严格不重叠的字段职责（总览不复述净值数字、平静日允许省略 `executiveSummary`/`netWorthSummary`/`yesterdayComparison`/`systemHealth.summary`/`marketAndNews.summary`/`riskNotes`、默认不写运行正常模块与常规 EQN 快讯）。
  - JSON Schema 保持全部顶层与嵌套键均为 `required`（空项统一用 `""` 或 `[]`，禁止 `null`/`undefined`），`parseDailyReportOutput` 附带 `formatVersion: 2` 与可选 `actionItems[].issueKey`，确保回退 `v0.285.0` 时旧版卡片与页面读新存档绝不崩溃。
- **飞书卡片 2.0 与网页精简展示（`src/daily-report/card.ts`、`web/src/DailyReportPage.tsx`）**：
  - 飞书卡片严格复用 `src/service/feishu-card.ts` 生产验证原语（`div/plain_text`、`column_set`、`hr`，禁用 `markdown` / `collapsible_panel` / `table`）：副标题标明「需处理 N 项」或「今日无需操作」，顶部净值双栏卡后紧跟结论 Banner（平静无待办用 `green-50` + `✓ 今日无需操作`）与前置待办；健康的 `systemHealth`、空机会/快讯与空风险提示完全省略；旧版 v1 存档中的正常策略压缩为单行展示；首遇 `17,400` 字节上限即折叠剩余块防止乱序。
  - 页面（`#/daily-report`）同步为 15 秒扫描结构：标题行自带待办状态或 `✓ 今日无需操作` 徽章，待办置顶，空解读/空风险/空机会直接不渲染；旧版 v1 历史归档的健康系统状态与正常策略自动收入 `<details>` 折叠块；「多日记忆」区域直观展示结构化指标基线日与追踪事项（首次日期、持续天数与「冷却降噪」标签）。
- **验证与回滚**：
  - 覆盖单元测试（`test/daily-report-{delta,card,collector,service,form,robot}.test.ts` 与 `test/read-token.test.ts`）及真实无头 Chrome 双视口验收（`web/browser/daily-report.test.mjs`，1280×800 与 390×844，校验旧版 v1 折叠、v2 事件日、v2 静默平稳日、凭据过期横幅、零横向溢出、零内联样式与零 CSP 报错）。
  - **回滚版本**：**`v0.285.0`**（`sudo bash install.sh --version v0.285.0`，零配置/数据库迁移，历史 v1/v2 日报存档与记忆均兼容）。

## 8 跨日异常的恢复证据（2026-12-16，R2）

- 日报按具体异常检查今天的读数。采集失败、降级、停用、缺来源、缺子模块或缺必要字段时，未能复核的旧项单列为「状态未知」，注明上次确认日期，禁止推断恢复或仍在持续。再次读到异常时沿用原追踪，只有明确正常的读数才能消除该项。
- 影响范围为 `src/daily-report/{collector,delta,prompt,schema,store}.ts`、`src/service/daily-report-wiring.ts` 和日报定向测试。采集源自身的异常和业务异常分开追踪，日报记忆继续使用原有的 16 项、8 KiB 上限。未知期间保留原证据，不刷新上次确认日期、次数或规模。
- DEX 明确不可用的子视图即使带有缓存值也不采信。系统连线检测中、循环尚无成功记录时保留待核实项。期权对账、期权持仓和资金费求解的记忆 JSON 增加可选最后观测时间 `lastSeenAt`（毫秒），成功时间须晚于上次故障，资金费采集还须处于运行中。旧记忆只有日期时，须在该日结束后读到新的成功记录。
- 缺少恢复证据时可能多保留一条待核实记录。回滚至 `v0.287.0` 无需迁移配置、数据库或历史日报。
- 不改交易执行、授权、定时任务或 AI 输出格式，不追溯重建旧版已删的异常。

## 9 全模块接入与异常成交/残腿/分策略盈亏汇总（2026-12-18，R3，回滚版本 `v0.306.0`）

补齐 AI 每日汇报对 `v0.306.0` 新增 6 个模块的只读采集覆盖，并新增服务端确定性「异常成交 / 滑点 / 残腿复盘」「分策略可用盈亏归因」「跨策略状态概览」，定级 **R3**（涉及跨模块只读接线与双重脱敏边界）。

### 9.1 变更前对齐（R3 四项）

- **用户可见行为**：
  - 采集器新增 `crossEx`（纯本地 `readonlyState()`，0 交易所请求）、`exdivArb`（`stateView({ readonly: true })`，0 写库/0 外网）、`capYt`（`touch: false`）、`fundingArb`（`touch: false`）、`tokenRegime`（`touch: false`）、`crowdsec`（本机只读文件，不传原始攻击源 IP）6 个采集源，并为 `cexWick` 补充近 24 小时滑点/逆向选择遥测摘要。
  - `facts` 新增三个**可选**确定性汇总字段（向后完全兼容旧版 v1/v2 归档与 `v0.306.0` 回滚）：`executionReview`（聚合双腿、CrossEx、除息套利、CEX 接针、DEX、Apyx、MEV 的残腿/单腿、异常成交、滑点偏高、回滚与停机）、`pnlAttribution`（按各策略原始统计口径展示可用已实现/浮盈/资金费/净额，绝不混用时间窗或编造零值）、`strategyOverview`（全部已启用策略与监控模块的统一状态概览）。
  - `prompt.ts` 修正旧文案（移除已过时的「已下线模块（如 CrossEx）」措辞改为 `ASTER 配对`），注入上述三块确定性汇总并继续执行 `createRedactor` + `assertNoSecretLeak` 双重脱敏；飞书卡片 2.0 渲染异常复盘与非静默日的分策略盈亏参考（严格遵守 `17,400` 字节上限与安全原语）；网页 `#/daily-report` 展示新增摘要区块（零内联样式，支持 1280/390 双视口，旧版归档自动隐藏空区块）。
- **影响面**：
  - `src/daily-report/{schema,store,collector,delta,prompt,card}.ts`、`src/service/daily-report-wiring.ts`、`src/service/main.ts`（仅 `buildDailyReportCollectors` 接线，不改告警或其他模块逻辑）、`web/src/{daily-report-types.ts,DailyReportPage.tsx}`。
  - 不改 `daily-report.sqlite` 表结构、不开放 `/api/daily-report*` 给只读令牌、不改 `dr_memory` 8 KiB 上限（`store.ts` 已在 `SNAPSHOT_ALLOWED_KEYS` 与 Tier 5 `dropOrder` 中纳入 6 个新子块）。
- **失败表现与回滚**：
  - 6 个新增采集源均遵守单源 3 秒 / 全局 8 秒有界超时与第 8 节跨日恢复证据纪律（仅明确健康读数才结案 `crossex:*`、`exdiv:*`、`cap_yt:*`、`funding_arb:*`、`token_regime:*`、`crowdsec:*`、`cexWick:attention`）。任一模块不可用或降级仅标记该源并保留既有追踪证据，绝不阻断日报生成或拖垮主服务。
  - **回滚版本**：**`v0.306.0`**（零配置/数据库迁移，历史 v1/v2 与新版归档/记忆均可无损读取）。
- **本期不做**：
  - 不改变 `DAILY_REPORT_JSON_SCHEMA` 必需字段契约，不把日报接口开放给只读令牌，不新增外部行情联网请求。

## 10 口径与代际一致性修复（#210 / #229 / #230，2026-12-19，R2）

- **资产来源代际原子校验（#210）**：
  - `src/service/domain-assembly.ts` 与 `src/service/daily-report-wiring.ts` 将 `AssetStore.dailyReportSnapshot()` 注入日报采集器；`src/daily-report/collector.ts` 优先通过单事务快照一次性获取 `{ state, ledger, dailyChanges }`，并以 `verifyAssetSnapshotIdentity` 强制校验三者 `imported` 布尔值一致，且已导入时非空 `generation` 与 `importedAt` 完全相同。
  - 若运行在仅提供三独立接口的回退路径上，采集器按 `ASSET_CONSISTENCY_MAX_ATTEMPTS = 3` 做有界重读；仍不一致或缺少代际字段时 fail-closed 报错，将 `sources.asset` 与 `facts.netWorth` 同步降级为 `unavailable`；`buildNetWorthFact` 内保留二次代际兜底校验，杜绝两代账本混算净值或跨日变动。
- **原油 7 日滚动盈亏跨日核算与币种保留（#229）**：
  - `src/service/daily-report-wiring.ts` 的 `projectOilPnl` 保留原油 `currency`（如 `USDT`）、`range`、`status`、`now`、`requestedStart`、`start`、`sampledAt`、`ledgerComplete`、`ledgerCoveredUntil`（多账号均有效时取最小覆盖水位）、`ledgerErrorCount`、`entryTotal`、`entryPages`、`entryPage`、`oldestShownEntryAt`、`latestEntryAt` 及脱敏 `recentEntries: [time, amount][]`（仅时间与金额，最多 50 条，不含账号/场所/标的编号）。`collector.ts` 将 `recentEntries` 置于 `boundJson` 5.5 KB 预算之外避免挤占 `rules`/`native`，`prompt.ts` 在序列化给模型的 `### 模块 dualLeg` 前剥离 `recentEntries`。
  - `collector.ts`（`buildPnlAttribution`）、`prompt.ts` 与 `card.ts` 将原油统计口径标为 `近 7d 滚动`（按实际 `range`）并按实际 `currency` 渲染（不再硬编码 `USD`）。
  - `schema.ts` 与 `delta.ts` 移除把 7 日滚动 `totals.net` 当累计值相减的逻辑，在 `metricsSnapshot.dualLeg` 落盘 `oilPnlRange`、`oilPnlCurrency`、`oilPnlWindowStart`、`oilPnlWindowEnd`、`oilPnlCursorAt = min(now, ledgerCoveredUntil)`，由 `evaluateOilPnlDelta` 按 `(prevCursor, currCursor]` 严格核对同窗同币种且完整未截断的新增流水并输出 `原油新增流水盈亏`；遇到分页截断、流水不完整、跨窗断层、币种/区间变化或旧版记忆缺少基线元数据时，fail-closed 退化为 `comparisonNotes` 说明（不伪造增量，也不打破 `isQuietDayHint`）。
- **Deribit IV 365D 极值完整度与时效门控（#230）**：
  - `src/service/daily-report-wiring.ts` 的 `projectIv` 为 BTC 与 ETH 各自保留 `stale`、`staleSeconds`、`sourceAt`、`receivedAt`、`d365Complete`、`dailyComplete`、`sampleDays365`、`error`、`errors`。
  - `schema.ts` 新增 `DailyReportIvQuality` 与可选 `options.{btcIvQuality,ethIvQuality}`；`delta.ts` 通过 `assessIvCurrency` 按币种独立校验（绝不借用另一币种状态），仅在 `stale === false`、`receivedAt`/`sourceAt` 未过期、`d365Complete === true` 且 `dailyComplete !== false` 时放行 365D 极值进入 `opportunitySignals`；样本不足、上游不完整或缓存过期时改写入 `limitedSignals`（在提示词中标注原因，不打破静默日判定），并对 `BTC DVOL` / `ETH DVOL` 跨日 `metricChanges` 屏蔽明确陈旧读数。
- **验证与回滚**：
  - 覆盖 `test/asset-store.test.ts`、`test/daily-report-collector.test.ts`、`test/daily-report-service.test.ts` 与 `test/daily-report-delta.test.ts`（含真实 `AssetStore`、`createOilPnl` 与 `createOptionsIvMonitor` 离线集成测试）。
  - 无表结构或配置迁移，记忆与事实结构仅新增向后兼容的可选字段，可无损回滚至 `v0.326.0`（基线 `302113eb`；合并到 `v0.326.1` 后亦可直接回滚至 `v0.326.1`）。

## 11 审计二批 P1 契约与归因修复（2026-12-19，R2）

- **CrossEx 状态契约与对冲冲突追踪（`src/service/daily-report-wiring.ts`、`src/daily-report/{schema,collector,delta}.ts`）**：
  - `projectCrossEx` 兼容匹配实际状态 `'fail' | 'reject' | 'cancelled'` 及原别名，避免 `failedOrders` 恒为 0；补充脱敏布尔态 `iocConflict`、`hasPendingOrder`、`hasPendingHedge`、`hasPendingLeverage`（不透传原始委托编号）；`collector.ts` 与 `delta.ts` 统一按 `pendingConflict || iocConflict` 识别未决冲突，仅在 `pendingConflict === false && iocConflict === false` 时结案 `crossex:conflict`。
- **分策略盈亏归因与跨所持仓归并准确性（`src/service/daily-report-wiring.ts`、`src/daily-report/{collector,delta}.ts`）**：
  - `fundingbook` 净额改按 `realized + funding - fees` 扣减非负手续费，任一分项缺失时置 `null` 不补 0。
  - `exdivArb` 移出开仓静态 `estimatedPnlUsd` 累加，仅汇报累计已实现盈亏（静态预期仅作未计入净额的备注参考），杜绝部分平仓重复计入。
  - `native` 跨所浮盈在 `projectNativeState` 截断前 10 条 `pairs` 之前按 `complete === true` 与全量配对计算 `totalUnrealizedPnlUsd`；`complete !== true`、列表截断或任一配对缺浮盈时置 `null`，不再把失败空列表当 `0` 制造假跨日暴跌。
  - `summarizeAssetPositions` 仅对 `status === 'live'` 作用域进行跨所多空抵消归并，要求全员具备 USD 稳定币计价与有限浮盈才输出 `netPnlUsd`，并剥离 `dex:` 前缀（如 `xyz:TSLA` → `TSLA`），避免陈旧仓位或前缀拼接隐藏真实裸敞口。
- **跨日消项通道解耦（`src/daily-report/delta.ts`）**：
  - `scanIssues` 区分采集通道完整与业务子告警：`system` 因某一子告警处于 `degraded` 时，仍允许其他具备完整观测且明确恢复的 `sys:*` 子告警独立消项（`unavailable` 通道仍严格拦截）；`pos:stale_scopes` 独立依据 `assetPositions` 通道判定，不再被净值快照 `partial`/`staleSnapshot` 阻塞消项。
- **验证与回滚**：覆盖 `test/daily-report-collector.test.ts` 与 `test/daily-report-delta.test.ts` 新增回归用例。无库表或配置迁移，可无损回滚至 `v0.327.0` / `v0.326.1`。
