# 研究室接入 r23 执行质量指标与 24/7 影子模拟对照（R2）

## 范围与回退

基于基线 `v0.281.1`（`0221b549`），仅改平台侧 7 个功能与文档文件（`src/service/xyz-lab.ts`、`web/src/XyzLabPage.tsx`、`web/src/styles.css`、`test/xyz-lab.test.ts`、`web/browser/xyz-lab.test.mjs`、`docs/frontend.md`、`docs/dexspread.md`），外加本审查记录。不改动独立原型仓库 `xyz-io-lab`，不修改 `/api/xyz-lab` 仅登录会话鉴权边界（继续拒绝全部只读令牌与查询参数），无配置、数据库或 systemd 单元变更。回滚版本 **`v0.281.1`**（`0221b549`）。说明见 [frontend.md](../frontend.md) 与 [dexspread.md](../dexspread.md) 第 90 节。

## 独立审查与复核记录

### 首轮独立审查（`r2-reviewer`，结论：CHANGES_REQUESTED）

独立只读子代理核对工作区相对 `origin/main` 的全部差异，并将 `D:\xyz-io-lab` 真实输出（`createCarryV2Shadow().compactView()` 与 `engine().metricsView()`）直连输入 `shadowView()` / `ladderMetricsView()` 做 1:1 协议互操作核验（两者均全量通过，零 `0x`、字节数分别 `5,528 B <= 32 KiB` 与 `720 B <= 8 KiB`）。首轮结果：**P0：0，P1：2，P2：2，P3：2**。

- **已修复并补齐回归测试的 6 项意见**：
  1. `[P1-1] web/src/XyzLabPage.tsx`（`ShadowPanel`）：`compactView(Date.now())` 每次 HTTP 响应均以当前时刻填充 `shadow.at`，仅查 `now - shadow.at > 45_000` 无法在行情断流时触发过期告警。已改为同时校验 `now - shadow.at > 45_000` 与 `now - (max(symbols[].sourceAt) ?? shadow.startedAt) > 45_000`，区分回报过期、盘口源停更与启动后无盘口帧三种提示，标题时间同步展示最新盘口源时间。
  2. `[P1-2] web/src/XyzLabPage.tsx`（`LadderPanel`）：`flattenMode` 原按 `(snapshot.layers ?? 0) > 0` 判定归零，存在将 `layers: null` 或 `layers: 0` 但净仓未归零误标为「安全平仓已归零」的风险。已将 `posKnown`/`flatVerified` 提至 `baseStatus` 之前，严格区分为 `安全平仓已归零` / `安全平仓中` / `安全平仓（待核实）`。
  3. `[P2-1] src/service/xyz-lab.ts` 与 `web/src/XyzLabPage.tsx`：`ladderMetricsView` 显式拒绝 `rejectsByCode` 与 `topGateBlocks[].reason` 中的 `__proto__`/`constructor`/`prototype`（并通过 `Object.defineProperty` 写键）；前端 `gateLabel`/`rejectLabel` 改用 `Object.hasOwn` 防止原型属性（如 `toString`）泄漏。
  4. `[P2-2] web/src/XyzLabPage.tsx`（`LadderPanel`）：新增 `effectiveMetrics = ownIssue || (metrics && !globalProblem && now - metrics.at > LADDER_STALE_MS) ? null : metrics`，主快照降级保留或指标自身超过 5 秒过期时隐藏指标字段，杜绝新旧快照混显。
  5. `[P3-1] src/service/xyz-lab.ts` 与 `web/src/XyzLabPage.tsx`：`shadowView` 校验 `(layers > 0) === (side !== null)`（与 `reference-replay.ts` 1:1 一致），前端同步对非预期 `side` 防御回退「方向未知」。
  6. `[P3-2] web/src/XyzLabPage.tsx`：调整 `guideRenderedInline`，使 `authorization`/`blocked`/`network` 等排查指引 `Callout` 可与 `upgradingMode`/`flattenMode` 共存而不被掩盖。

### 二轮增量复核（`r2-recheck`，结论：PASS）

全新独立只读子代理逐条核验全部 6 项修复、回归单测与浏览器测试以及文档同步。结论：**达到 R2 合并门槛（P0：0，P1：0，P2：0，P3：0）**，零回归。

## 验证

- **已运行（Windows 原生，修复后终版）**：
  - `pnpm check`：通过（0 TS 错误）。
  - `pnpm build:web`：通过（2244 模块，`XyzLabPage-PE8JoO9T.js 37.01 kB | gzip: 12.36 kB`）。
  - `node --test --test-reporter=dot test/xyz-lab.test.ts`：13/13 通过（含 r23 `/v1/metrics` 与 `/v1/shadow` 严格白名单、零 `0x`、原型键拦截、`layers`/`side` 一致性、四路并发单飞、pre-r23 `403`/`404` 静默降级、超限/5xx/畸形隔离与节流脱敏日志）。
  - `node --test --test-reporter=dot test/web-css.test.ts`：1/1 通过。
  - `node --test web/browser/xyz-lab.test.mjs`：10/10 通过（无头 Chrome `1280×800` 与 `390×844` 双视口，覆盖旧版兼容、r23 指标与落盘/WAL 告警、预热 3 档、`flatten` 未知/残留/归零、`upgrading` 与排查指引共存、`toString` 键防御、`ladder` 异常及指标过期隔离、影子模拟 11 标的表与三重 45 秒过期、401 清空、零操作按钮、零内联 `[style]` 与零横向溢出）。
- **未运行（延后至主线 CI / 线上验证）**：
  - 真实生产服务器运行中的 `127.0.0.1:18745/v1/metrics` 与 `127.0.0.1:18744/v1/shadow` 接口（已由本地四路回环替身及跨仓直连真实生产者对象覆盖）。
  - 完整 Linux CI 矩阵（含全量测试、安装与 systemd 验收）交由主线 CI 验证；未执行任何部署或线上变更。
