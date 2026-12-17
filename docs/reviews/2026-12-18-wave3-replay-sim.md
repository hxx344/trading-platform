# Wave 3：统一行情录制、确定性历史回放引擎与多策略离线模拟（w3-replay-sim）

2026-12-18，R2。回滚基线：**`v0.311.0`**（主工作树与 `origin/main` 分叉基线均为 `d17f5b14` / `v0.311.0`）。本模块 100% 离线确定性，不导入 `src/live/`、不触碰实盘交易接口、不修改主执行库 `executor-live.sqlite` 与 `config.json`/`secrets.json` 格式；新增独立 SQLite 存储 `replay-sim.sqlite` 与 `<dataDir>/recordings/` 沙箱，全部 `/api/replay/*` 路由会话独占（只读令牌 403、`POST` 强制 `x-pa-executor: 1`），前端 `#/replay` 独立懒加载（`index.css` 零增长）；回退至 `v0.311.0` 零迁移、完全无损。详见 [docs/replay-sim.md](../replay-sim.md)。

## 范围与方法

- 独立只读审查：由 `w3-verifier-app` 按 `docs/code-review.md` D1–D7、`docs/frontend.md` 第 7 条及 `LESSONS.md`（L100、L201、L202、L207、L208、L214、L227）对研发分支 `swarm-w3-replay-sim-af85c1eb` 进行两轮审查——首轮审查 `d17f5b14..6aef024a`（`R1_SHA=6aef024a`，#102 → #104 检出 0 P0 + 6 P1 + 3 P2），增量复审 `6aef024a..2a3f6326`（`FIX1_SHA=2a3f6326`，#110 → #112 批准，P0=0、P1=0、P2=0）。
- 主工作树合入：在 Wave 3 第一批提交（`72368c43`，已含 `w3-shared-primitives`）之上零冲突 cherry-pick 至 `3a55d0e3`（首版，原 `6aef024a`）与 `d070994f`（R2 修复，原 `2a3f6326`），其中 `scripts/test-durations.json` 自动干净合入并完整保留两路新增测试条目。
- 实际改动文件（`git diff --name-only 72368c43..d070994f`，共 28 个）：
  - 新增（17 个）：`docs/replay-sim.md`、`scripts/replay-sim.mjs`、`src/replay/{builtins,datasets,engine,format,http,recorder,store,strategies,types,wiring}.ts`、`test/replay-sim.test.ts`、`web/browser/replay.test.mjs`、`web/src/{ReplayPage.tsx,replay-model.ts,replay.css}`
  - 修改（11 个）：`scripts/test-durations.json`、`src/service/{executor-modules,main}.ts`、`test/{read-token,workspace-nav}.test.ts`、`web/browser/sidebar.test.mjs`、`web/src/{App.tsx,TerminalShell.tsx,route-parse.ts,workspace-nav.ts}`、`web/test/live-resource.test.mjs`

## 首审发现与增量闭环（#102 -> #104 -> #110 -> #112）

| 等级与编号 | 触发与影响 | 修复与失败路径验证（`6aef024a..2a3f6326` / `d070994f`） |
| --- | --- | --- |
| P1-1 | `src/replay/format.ts` `adaptDexSampleRow` 强求嵌套 `raw.a`/`raw.b`，与真实落盘扁平 `Sample` 字段失配；`adaptDexTickRow` 吞掉逐笔断流断点行 `[t, null, null]` 记作 `malformedLines`，致回放沿用陈旧盘口 | `adaptDexSampleRow` 改为按 `src/varlighter/model.ts` 真实扁平字段解析（`aBid0`/`aAsk0` 优先回退 `1k`，完整映射 `aAt`/`bAt`/`receivedAt`/`aMark`/`bMark`/`aIndex`/`bIndex`/`aFunding`/`bFunding`）；`adaptDexTickRow` 将 `[t, null, null, ...]` 映射为 `gap(book_unavailable)`；补齐真实扁平样本与断点单测 |
| P1-2 | `src/replay/datasets.ts` 每次 `GET /api/replay/datasets` 同步全量读取/解压最多 100 个大文件，`parseRecordingText` 达 `maxEvents` 后不早停，且硬传 `maxEvents: 10000` 静默造假截断计数与 `endTs`（违 L202） | `parseRecordingText` 达 `maxEvents` 立即 `break` 并标记 `truncated: true`；`listReplayDatasets` 按 `(mtimeMs, ctimeMs, size)` 缓存并限定 64 KiB 头扫描与 2 MiB 总扫描预算，未扫完全文/截断时 `eventCount`/`endTs` 诚实返回 `null`；补齐早停与大文件单测 |
| P1-3 | `src/replay/engine.ts` `hasFreshDepth` 未校验 `depth` 时间戳不早于当前最新 `quote`，在 `quote` 更新早于 `depth` 时撮合静默回退到数秒前旧深度（违 L100） | `hasFreshDepth` 强制 `leg.depth.recvTs >= leg.quote.recvTs && leg.depth.sourceTs >= leg.quote.sourceTs`；补齐旧深度不得覆盖更新一档报价单测 |
| P1-4 | `src/replay/builtins.ts` 两内置基准异常帧造成 `sourceTs` 严格倒退，违反 L214 单调规范，导致序列化落盘再解析后 `inputHash` 与统计不一致 | `fmt` 经 `decimal(...)` 规范去尾零，异常帧改为保持 `sourceTs` 持平并延后 `recvTs`；补齐两内置基准 `serializeRecording -> parseRecordingBuffer -> runReplaySimulation` 0 丢弃且 `inputHash`/`stats` 全等单测 |
| P1-5 | `src/replay/recorder.ts` 重启续写遇墙钟回拨时 `fullEvent.recvTs` 小于 `gap` 导致排序错乱；`resumedLegs.delete(key)` 早于配额预检，首条拒写会永久丢弃重启 `gap`（违 L214） | `fullEvent.recvTs` 与 `gapEvent.recvTs` 统一单调钳制为 `Math.max(prev?.lastRecvTs ?? 0, input.recvTs)`；`resumedLegs.delete(key)` 延后至配额预检通过并入队后执行；补齐回拨与配额拒写回归 |
| P1-6 | `src/replay/engine.ts` 未将 `contractMultiplier` 计入数量/名义额/费用/PnL；流末 `gap` 结清静默丢弃持仓与开仓费；期末 `exitSpread` 硬编码 `closeA - closeB` 与 `bps` 策略单位错配（违 L208） | 全链路核算 `contractMultiplier`（含异乘数底层敞口对齐）；新增内部 `lastKnownQuotes` 仅作期末估值兜底保障流末 `gap` 不丢仓/费用；新增 `computeExitSpread` 按策略输出 `bps` 或绝对价差；补齐三项回归单测 |
| P2-1 | `src/replay/{datasets,recorder}.ts` 未先用 `lstatSync(..., { throwIfNoEntry: false })` 检测悬空符号链接目录（违 L201/L207） | 统一先经 `lstatSync(..., { throwIfNoEntry: false })` 拦截悬空 symlink/junction 并补单测 |
| P2-2 | 超 `MAX_REPORT_TRADES`（2000）笔时统计按截断后数组计算口径漂移，且无亏损交易硬返回魔数 `999` | 全量闭环成交在线累积 `tradeCount`/`winCount`/`lossCount`/`avgHoldMs` 与 Welford `sharpeRatio`，无亏损时 `profitFactor` 返回 `null`；补齐超 2000 笔回归 |
| P2-3 | `web/src/ReplayPage.tsx` 成交明细价格固定 `.toFixed(2)` 截断低价币种 | 后端 `formatPriceDecimal` 与前端 `formatReplayPrice` 保留动态精度（`< 0.01` 保留 8 位小数）并补单测 |

增量复审确认 P0=0、P1=0、P2=0（#112）。

## 已运行

- **独立复审实测（`swarm-w3-replay-sim-af85c1eb` / `2a3f6326`，#112）**：
  - `pnpm check`、`pnpm run lint:ts`（生产 1158 / 测试 515，0 违规）、`pnpm build:web`（`index.css` 44.60 kB / gzip 8.70 kB，0 增长；`ReplayPage` 懒加载 JS 40.40 kB / CSS 5.22 kB）、7 套单测 93/93 通过、3 套 Chromium 浏览器验收 9/9 通过（首屏 gzip 116,704 B <= 170 kB，1280/390 0 溢出 0 内联样式，新截图目视通过）、`git diff --check 6aef024a..2a3f6326` 通过。
- **主工作树两路联合回归（`d17f5b14..d070994f`，含 `w3-shared-primitives` + `w3-replay-sim`）**：
  - `pnpm check`：通过（exit 0）。
  - `pnpm run lint:ts`：通过（生产文件 1162 个、测试文件 516 个，0 违规，`as unknown as` 114/114，遗留 `any` 2/2，耗时 2292 ms）。
  - `pnpm build:web`：通过（2353 modules，518 ms；`index.css` 44.60 kB / gzip 8.70 kB 零增长；`ReplayPage` 懒加载 JS 40.40 kB / gzip 10.74 kB，CSS 5.22 kB / gzip 1.20 kB）。
  - 9 套联合定向单测（`test/replay-sim.test.ts`、`test/shared-primitives.test.ts`、`test/workspace-nav.test.ts`、`test/architecture.test.ts`、`test/read-token.test.ts`、`test/any-signal.test.ts`、`test/web-css.test.ts`、`test/executor-modules.test.ts`、`web/test/live-resource.test.mjs`）：**124/124 全部通过**（0 失败、0 跳过，耗时 25.18 s）。
  - 3 套浏览器验收（`$env:TP_WEB_TEST_DIST='web/dist'; node --test web/browser/replay.test.mjs web/browser/sidebar.test.mjs web/browser/loading.test.mjs`）：**9/9 全部通过**（0 失败、0 跳过，耗时 13.42 s；首屏 gzip 116,704 B <= 170 kB；1280/390 零横向溢出、零内联 `style=`、零 CSP 报错；`download.saveAs` CSV/JSON 导出通过）。
  - `git diff --check`：通过（exit 0）。

## 未运行

- 全量 `pnpm test`、Linux POSIX 权限/`systemd` 安装脚本实机验收（当前为 Windows PowerShell 5.1 本机环境，待 Wave 3 三路合齐后由分支 CI 与 Linux 主线 CI 覆盖）。
- `docs/frontend.md` 页面一览表「研究室 → 历史回放（`#/replay`）」条目由 `w3-pnl-analytics` 切片统一回填（发版前核对）。
