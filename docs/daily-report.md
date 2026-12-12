# AI 每日汇报（复用无头 `agy`、独立飞书日报机器人与净值日变动）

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
