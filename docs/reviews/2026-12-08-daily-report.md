# AI 每日汇报（复用无头 `agy`、独立飞书日报机器人与净值日变动，v0.211.0）审查记录

- **日期**：2026-12-08
- **范围**：分支 `mcp_daily_agent_report` 相对 `origin/main`（`6b559944`，最新正式版 `v0.210.0`）的全部改动；完整文件与边界清单见 [docs/daily-report.md](../daily-report.md)。
- **等级与审查方式**：**R3（高风险）** — 新增独立飞书日报机器人凭据文件（`daily-report-robot.json`，`0o600`）、会话专属接口（`/api/daily-report*`，只读令牌一律 403）、全平台 15 路只读快照白名单投影与防泄密边界、公共无头 `agy` 运行器抽离与进程级互斥闸门、独立 SQLite 归档库（`daily-report.sqlite`）及 `#/daily-report` 前端页面。执行多轮隔离上下文独立只读子代理审查：首轮拆分「后端安全/数据」与「前端/交互/CSP」双路全量审查，第 2 轮拆分双路独立复审，第 3 轮与终轮增量复核逐项核验关闭状态与真实模块契约。
- **回滚版本**：`v0.210.0`（`sudo bash install.sh --version v0.210.0`；不修改 `config.json`、`secrets.json`、`install.sh` 或任何已有 SQLite 库结构；旧版本不读 `daily-report.sqlite` 与 `daily-report-robot.json`）。

## 审查结论

最终状态：**P0 = 0，P1 = 0，P2 = 0，P3 = 0（全部已修复并经独立复核签核 APPROVE）**，满足 R3 合并门槛。

### 已核实维度（D1–D7）

- **D1 数据正确性与模块契约**：资产净值日变动（`facts.netWorth`）严格区分「2+ 条快照同口径日变动」「单日快照无基线」「0 快照」三态，服务端精确 KPI 直接绑定页面与飞书卡片 2.0，实时账本估值与旧快照日存在时点差时独立展示 `liveAdjustedUsd`，严禁将 `unexplained` 命名为交易收益；`daily-report-wiring.ts` 对 ASTER、原油/海力士/金油、原生跨所、Bybit 期权与 Deribit IV、CrossEx、Ondo、Aster 接针、DEX 价差（`noFetch: true` IPC）、MEV、Apyx（`touch: false`）、资金费组合、行情监控/Var 筛选与 EQN 快讯逐一按真实视图类型做白名单投影，不读私有订单/划转/账本 ID；`summarizeDependencyHistory` 优先按 `state === 'open'` 统计未恢复项。
- **D2 状态、乐观锁与生命周期**：`service.ts` 具备单飞锁、15 秒手动冷却、`runId` 强绑定取消、设置 `expectedRevision` 乐观锁（L089）、运行结束后重读最新 `sendFeishu`、`sendingReportIds` 在首次推送与手动重发间共享防重发锁，且在 `main.ts` `onStopped` 中置于 `notifier.flush()`/`notifier.close()`/`asset.close()` 之前排空；前端 `DailyReportPage.tsx` 具备 `selectedIdRef` + `reportAbortRef` + `selectSeqRef` 防历史切档与重发失败竞态，跨会话机器人表单状态自动防锁死，保存/移除/重载均调用 `resource.commit`。
- **D3 失败路径与有界恢复**：单模块 3 秒/总采集 8 秒超时隔离、损坏 `daily-report.sqlite` 在 `openDailyReportStore` 内全量 `try/catch` 平滑降级 503、`sendFeishu` 接入 `AbortSignal` 与 `anySignal`（L206）、`agy` 凭据过期自动暂停定时并单轮去重告警、`prompt.ts` UTF-8 码点与 UTF-16 代理对安全截断且必保闭合 nonce、`card.ts` 循环内预留折叠提示字节确保严格 `<= 17,400` 字节。
- **D4 安全、凭据与脱敏边界**：`robot-store.ts` 复用 `FEISHU_HOOK`/`FEISHU_SECRET_RE` 防 SSRF，经串行写队列消除 `save()`/`remove()` 复活竞态，`lstatSync` + `O_NOFOLLOW` + `0o600` 校验拒绝符号链接与权限过宽文件（L207），严格校验布尔标志；全平台聚合与诊断文本经 `cleanDiagnostic` + `createRedactor(randomBytes(32))`（含 `/api/varlighter/logs`、`/api/crossex/state`、`/api/varlighter/sources`）+ `assertNoSecretLeak` 双重脱敏；所有 `/api/daily-report*` 仅限会话访问，只读 MCP 令牌一律 403；无头 `agy` 保持 `--mode plan --sandbox --settings '{"toolPermission":"strict"}'` 与白名单环境（L211），与期权 AI 共用进程级 FIFO 互斥闸门。
- **D5–D7 前端、测试与文档**：懒加载 `daily-report.css` 保持首屏入口体积在 600 KB 预算内（`web/browser/loading.test.mjs` 通过），全页零内联样式与脚本、全部使用 `var(--border)` 等有效设计令牌、移除确认使用 `useDialogGuard()` 自定义暗色弹窗；`docs/daily-report.md`、`docs/frontend.md`、`docs/options.md`、`AGENTS.md` 已同步回填。

### 各轮问题与处理

| 轮次 | 级别 | 位置 | 问题摘要 | 处理 |
| --- | --- | --- | --- | --- |
| R1-后端 | P0 | `collector.ts`、`daily-report-wiring.ts` | ASTER/双腿原始对象可能带入 `tranId`/`receipt`/`clientOrderId`/账本 ID；问题日志与 `facts.sources` 未走 DEX 脱敏路径 | 已修复：全模块改为严格白名单投影；日志字段改名 `text` 并走 `/api/varlighter/logs`，CrossEx 走 `/api/crossex/state`，`facts.sources` 走 `/api/varlighter/sources` |
| R1-后端 | P0 | `src/daily-report/robot-store.ts` | `save()`/`remove()` 并发存在复活竞态；`statSync` 跟随符号链接；`keepSecret: true` 缺少无旧密钥与互斥校验 | 已修复：引入 `writeChain` 串行队列、改用 `lstatSync` 显式拒绝符号链接、补齐 `keepSecret` 与非布尔标志校验并补单测 |
| R1-后端 | P1 | `collector.ts`、`prompt.ts`、`card.ts`、`schema.ts` | 净值快照与实时账本口径混用、缺少 `noSnapshot` 字段、`Position.notional` 字符串解析及 `assetPositions` 体积限制 | 已修复：`adjustedUsd` 对齐快照口径、`liveAdjustedUsd` 独立展示、解析数值字符串并加 `boundJson` 上限 |
| R1-后端 | P1 | `daily-report-wiring.ts`、`main.ts`、`runtime.ts` | 多个模块视图字段名错配、缺运行时 `health` 读口、`oilPnl` 页码 1 基错配 | 已修复：`runExecutor` 新增 `onStatusSource`、`oilPnl` 改 0 基页码、重写各模块投影 |
| R1-前端 | P1 | `DailyReportPage.tsx`、`daily-report-form.ts` | 跨会话机器人表单可能锁死 URL/密钥选择；历史切档与重发失败缺少取消/同步保护；`dailyDraftDirty` 将空分钟 `''` 误判为 `0` | 已修复：跨会话自动归一化表单状态、`handleSelectReport` 接入 `AbortController` + `selectSeqRef`、正则校验脏检测并补单测 |
| R1-双路 | P2/P3 | `service.ts`、`store.ts`、`prompt.ts`、`card.ts`、`feishu.ts`、`daily-report.css`、`DailyReportPage.tsx`、`docs/daily-report.md` | 停机顺序、`sendFeishu` 中止信号、`store.ts` `prepare()` 异常隔离、卡片折叠字节预留、CSS 未定义令牌 `var(--line)` 与负边距、原生 `window.confirm`、严重度排序与文档文件清单 | 全部已修复并补齐回归测试 |
| R2-后端 | P1 | `src/service/daily-report-wiring.ts` | 11 处模块细分字段/枚举仍与真实视图存在偏差（ADL `incident`、划转 `confirmed`/`expired-*`、原油规则 `live.phase`、双腿 `positionsView().accounts`、Options/IV、Ondo `incident`、DEX、FundingBook、永续 `signals`） | 已逐一对照各模块真实源码类型重写投影并补齐真实结构回归单测 |
| R2-后端 | P1 | `collector.ts`、`card.ts`、`prompt.ts`、`DailyReportPage.tsx` | 仅存在 1 条历史日快照时将实时账本净值冠以旧快照日标签 | 已修复：`noSnapshot || dailyChangeUsd === null` 统一走无对比基线分支，明确标为当前实时账本净值与「无基线」 |
| R2-前端 | P1 | `DailyReportPage.tsx` | `handleResend` 使用陈旧闭包 `selectedId` 且失败补拉未受 `reportAbortRef`/`selectSeqRef` 纳管 | 已修复：新增 `selectedIdRef`，失败补拉在 `finally` 解锁 `busy` 前 `await` 并受 `reportAbortRef` + `selectSeqRef` 纳管，`回到最新` 在 `busy` 时禁用 |
| R2-双路 | P2/P3 | `service.ts`、`daily-report-wiring.ts`、`collector.ts`、`prompt.ts`、`robot-store.ts`、`docs/daily-report.md` | 首次推送未占 `sendingReportIds`、CrossEx `alerts` 未命中诊断清洗列表、依赖历史 `ongoing` 口径、`sliceCharsSafe` 代理对安全与 80 KiB 真截断测试、机器人非布尔校验及文档 `unlink` 口径 | 全部已修复并补齐单测 |
| R3-复核 | P1/P3 | `daily-report-wiring.ts`、`DailyReportPage.tsx`、`test/daily-report-collector.test.ts` | `projectNativeState` 3 处字段（`r.phase`、`balance/positions.error`、`p.rulePhase`）错配；`summarizeAccounts` 冗余 `ok:null`；历史表无基线文案 | 全部已修复并经第 4 轮独立复核签核 **APPROVE（P0/P1/P2/P3 = 0）** |

## 已运行与未运行

- **已运行（本机 Windows）**：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - 单元测试与回归：`test/ai-runner.test.ts`、`test/daily-report-robot.test.ts`、`test/daily-report-collector.test.ts`、`test/daily-report-card.test.ts`、`test/daily-report-service.test.ts`、`test/daily-report-form.test.ts`、`test/read-token.test.ts`、`test/any-signal.test.ts`、`test/executor-modules.test.ts`、`test/options-ai-context.test.ts`、`test/options-ai-form.test.ts`、`test/options-ai-http.test.ts`、`test/options-ai-runner.test.ts`、`test/options-ai-service.test.ts`、`test/feishu-alerts.test.ts`、`test/feishu-deposit.test.ts`（全部通过）
  - `node deploy/component-digests.mjs .`（退出码 0，组件边界验证通过）
  - `web/browser/loading.test.mjs`（入口体积与路由加载预算通过）
  - 替身后端 Chromium 真实交互验收（`scripts/dev-daily-report.ts` 仅监听 `127.0.0.1`）：1280×800 与 390×844 完整通过独立机器人保存/测试卡片/`AppDialog` 移除确认、12:00 UTC+8 定时开关保存、含净值日变动完整日报生成、`auth_expired` 横幅与恢复、历史归档切换与重发；零横向溢出、零内联样式、零 CSP 违例、零控制台报错。
- **未运行（由 Linux CI 或生产实机核实）**：
  - Windows 跳过的 POSIX 文件权限（`0o600`）、符号链接拒绝（`symlinkSync`）、进程组信号强杀（`-pid`）与 `deploy/test-install.sh` 全套安装测试，由分支与主线 Ubuntu Linux CI 覆盖；
  - Linux 生产服务器上真实 `agy -p` 凭据登录态、全平台真实线上模块数据汇总与真实飞书群自定义机器人卡片送达效果。
