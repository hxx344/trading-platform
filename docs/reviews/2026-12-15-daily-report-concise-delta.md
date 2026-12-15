# 每日 AI 日报：极简增量简报与多日防复读追踪（R2）

## 范围与回退

基于基线 `v0.285.0`（`d768caff`），功能基线 `62dbe443`，审查修复 `22273319`，本审查记录见随后提交。

- 后端：`src/daily-report/delta.ts`（新增确定性多日指标基线提取、活跃故障检出、Delta 对比与防复读追踪记忆更新）、`src/daily-report/{schema,store,prompt,card,service}.ts`。
- 前端与预览：`web/src/{DailyReportPage.tsx,daily-report-form.ts,daily-report-types.ts,daily-report.css}`、`scripts/dev-daily-report.ts`。
- 测试与文档：`test/daily-report-delta.test.ts`、`test/daily-report-{card,collector,service,form}.test.ts`、`web/browser/daily-report.test.mjs`、`docs/{daily-report,frontend}.md`。

等级 R2：不改动 SQLite DDL、`config.json`、`daily-report-robot.json` 凭据存储、只读令牌 403 边界或实盘执行路径；改动聚焦每日日报增量计算、8 KiB 记忆裁剪、提示词与飞书/网页渲染。回滚版本 **`v0.285.0`**（`sudo bash install.sh --version v0.285.0`），零配置或数据库迁移，v2 日报全部顶层/嵌套键维持 `required`（空项统一用 `""`/`[]`）且继续写入 `openRisks`/`openActions`/`recentDays`，回退后旧版读取无异常。

## 独立审查

### 首轮（独立只读子代理，范围 `d768caff..62dbe443`）

结论：**P0：0，P1：1，P2：2**，修复前不满足合并门槛。审查者对照源码独立核对一致的内容：
- D1：对照 `src/service/daily-report-wiring.ts`、`src/daily-report/collector.ts` 及各策略源码核验全模块指标字段路径、单位与正负号（`oil.pnl.totals.{realized,funding,fee}`、`options.bybit.state.greeks.totals.*` 与 `maintenanceMarginRate`、Deribit IV `overview.{dvol,percentile365d}`、DEX `totals.netUsd` 与 `scalp.stats`、MEV `today.{profits,gasSpentEth}`、Apyx 指标、`fundingbook.round.expectedApr`、`varScreener` 年化费差与 `chainArb.top[0].netBps`）；核验良性/禁用/跨所抵消过滤及 `dateDiffDays`/`pickBaselineSnapshot` 跨日与同日重跑语义。
- D2/D3：`store.ts` `fitMemory` 5 档裁剪严格收口在 8 KiB 内且优先保留 `netWorth` 基线；`card.ts` 严格复用 `src/service/feishu-card.ts` 安全原语（无 `markdown`/`collapsible_panel`/`table`），首遇 `17,400` 字节上限即 `break` 并预留折叠提示字节；`prompt.ts` 5 档裁剪不误删 `netWorth` 与确定性 `delta` 段，超 80 KiB 硬截断始终保留 `nonce` 不可信边界。
- D4/D5：未触碰 `robot-store.ts`、`http.ts` 与 `module.ts`，保持 `createRedactor()` 与 `assertNoSecretLeak()` 链路；对照 `origin/main` 确认 `v0.285.0` 回滚与旧版 v1 历史归档双端兼容。
- D6/D7：前端无内联 `style=`、无 `<script>`、全量令牌化样式；文档与实际代码一致。

问题与处理：

1. `[P1]` `src/daily-report/delta.ts:680`：Apyx 折价机会信号使用 `zone !== 'normal'`，会把 `zone === 'unknown'`（报价缺失）与 `zone === 'premium'`（正溢价）误报为折价窗口，且连带破坏 `isQuietDayHint`。**已修复（`22273319`）**：改为仅在 `disc <= -0.5` 或 `zone === 'stress' | 'dip_watch' | 'extreme_dip'` 时触发，并在估值区间切换对比中排除 `'unknown'`；补充失败路径单测。
2. `[P2]` `src/daily-report/delta.ts:937-953`：同轮输出两条解析后同 `key` 的 `actionItems` 且命中前日记录时未做唯一键去重，可能写入重复 `key` 触发前端列表 duplicate key。**已修复（`22273319`）**：匹配前日待办时排除 `matchedPrevActionKeys`，并在更新、新增与冷却保留三条分支统一校验 `nextTracked.some(...)` 唯一键；补充重复待办单测。
3. `[P2]` `src/daily-report/store.ts:60-93`（关联 `delta.ts:972`）：`sanitizeTrackedItems` 与 `sanitizeSnapshot` 未校验合法日历日期，脏 `lastSeenDate` 在进入 3 日冷却移位时会触发 `shiftChinaDate` 抛 `RangeError` 导致整份记忆写入静默失败。**已修复（`22273319`）**：导出 `schema.ts` 的 `isValidCalendarDate` 并在 `store.ts` 过滤非法日期、剥离非法 `cooldownUntilDate`，同时在 `delta.ts` 增设回退守卫；补充脏日期容错单测。

### 二轮增量复核（独立只读子代理，范围 `62dbe443..22273319`）

结论：**PASS（P0：0，P1：0，P2：0）**。三条问题及 `isValidCalendarDate` / `sanitizeSnapshot` / `sanitizeTrackedItems` 全部直接调用方逐项核实闭环且无回归，未引入新复杂度，无需升级深审。

## 验证

- **已运行（Windows 本机）**：
  - `pnpm check`：通过（修复后最终版本）。
  - `pnpm build:web`：通过（前端源码未再变更）。
  - 单元测试：`node --test --test-reporter=dot test/daily-report-delta.test.ts test/daily-report-collector.test.ts test/daily-report-card.test.ts test/daily-report-service.test.ts test/daily-report-form.test.ts test/daily-report-robot.test.ts`（修复后全部通过）与 `test/read-token.test.ts`（通过）。
  - 真实无头 Chrome 双视口验收：`node --test --test-reporter=spec web/browser/daily-report.test.mjs`（`1280×800` 与 `390×844` 双视口 2/2 通过，验证旧版 v1 正常模块/系统健康自动折叠、v2 事件日待办置顶与交易机会、多日基线与追踪事项、v2 静默平稳日空区块省略与 `✓ 今日无需操作`、历史归档切换、`agy` 凭据过期横幅、零控制台报错、零 `pageerror`、零 CSP 违规、零内联 `style=`、零横向溢出）。
- **Linux CI**：推送分支并执行 `ci.yml` 全套检查（见发布提交）。
- **未运行**：Linux 服务器上真实无头 `agy` 生成与真实飞书群推卡（本机离线环境，由单元与浏览器桩覆盖契约；飞书卡片严格复用 `src/service/feishu-card.ts` 既有生产原语）。
