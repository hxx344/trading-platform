# 合约价差聚焦 30 天稳健资金费套利

2026-12-25，R2。发布基线 `1dcae0a0`（`v0.384.0`），功能范围 `1dcae0a0..057181d2`。从 `origin/main`（`1dcae0a0`）在独立工作树开发并完成两轮隔离审查，未带入本机其他分支提交。仅改动只读结算稳定度分析、`scanner-data` 双向缓存与前端筛选/排序/短名单/界面交互，不改下单执行、账户凭据、配置文件与 SQLite 结构。

## 审查轮次与范围

- **首轮独立只读审查**（R2，上下文隔离）：覆盖功能基线 `1dcae0a0..3674f829`（39 文件），涉及 `src/vendor/perpetual-funding-stability.ts` 前后端单一真源与双向稳定度聚合、`perpetual-scanner-data-service.mjs` `WeakMap` 缓存与 L049 时效投影、`settlement-collector.ts` / `perpetual-funding-history-service.mjs` 只读 `clone: false` 与写时复制、`settlement-store.ts` 严格升序快路径、`perpetual-quality.ts` 30d/7d 稳定度门禁，以及前端全新浏览器默认聚焦「资金费套利 + 30天稳健」、严格门槛与偏好迁移（v1→v2、v4→v5）、30 天短名单口径、`30天稳健` 列与筛选面板/工具栏/空态交互。结论：`P0=0`，`P1=3`，`P2=4`，`P3=2`。
- **修复与增量复审**（R2，另起独立只读子代理，上下文隔离）：覆盖修复增量 `3674f829..057181d2`（13 文件）及全部共享契约直接调用方与新增失败路径测试。结论：**`P0=0`，`P1=0`，`P2=0`，`P3=1`**，通过 R2 合并门槛，无新引入回归，无需升级深审。

## 审查问题闭环

- `[P1-1]` 任一腿处于 `status === 'pending'` 但保留历史 `coverage` 时（如 `settlement-collector.ts` 增量复查 `head.empty >= 1`），`fundingWindowTotal` 返回 `asOf: null` 而 `analyzeFundingStabilityPair` 仍产出 `stability.status: 'ready'` 导致逃逸 L049 时效与超前截止检查：`perpetual-scanner-data-service.mjs` 在 `computed.asOf === null` 时与 `total` 同态收敛且置 `forward/reverse: null`；`perpetual-scanner-data.ts` 中 `scannerDataStabilityForPair` 对 `value.asOf === null` 增加防御性 fail-closed 降级。已在 `test/perpetual/scanner-data.test.mjs` 补齐 `pending` 带覆盖、超时推进与伪造 `asOf: null` / 超前 `asOf` 单测。
- `[P1-2]` `PerpetualScannerDataCache` 中 `stabilityAttempted` 在非稳定度刷新拿到新 `asOf` 并丢弃旧 `stability` 后仍粘滞为 `true`（重开「30天稳健」最长卡死 5 分钟），且同 `asOf` 收到无 `stability` 的 `error` 响应时保留旧 `ready`：`perpetual-scanner-data-feed.ts` 在 `mergeWindow` 对同 `asOf` 非 `ready` 响应同步投影 `status/reason`，在 `load()` 中先合并窗口再置 `stabilityAttempted = wantStability || merged.stability !== undefined`。已在 `web/test/perpetual/scanner-data-feed.test.mjs` 补齐状态转移与 10 秒内立即升级回归测试。
- `[P1-3]` 存在成交额/持仓量等其他 `scannerData` 需求时暂闭「30天稳健」，旧 `scannerData` 槽位遮蔽实时刷新的 `fundingHistoryReport`：从 `MonitorPerpetual.tsx` → `PerpetualScannerTable.tsx` → `PerpetualScannerRowCells.tsx` 透传 `scannerStabilityActive={Boolean(scannerRequirements.stability)}`，`resolveDirectedStability` 仅在订阅稳定度且包含对应窗口时读取 `scannerData`，`PerpetualShortlist` 与 `shortlistLeadRows` 同步守卫 `scannerHistory`。已在 `web/browser/monitor-loading-stability.test.mjs` 补齐浏览器回归测试。
- `[P2-1..4]` 全部同批修复并复核：`failedWindow` 在冷启动 `stability: true` 失败或缺失窗口时补齐合法 `error` 占位稳定度对象（补单测）；`rangeEmptyMessage` 调整为先判上游 `rangeSelection.pending`，再判已过 30 天稳健等待持续性/深度核验，最后归因 30 天稳健门槛；`fundingStabilityRankScore` 对全部 4 个 `s30` 数值指标补充 `Number.isFinite` 守卫（补单测）；以上失败路径单测与浏览器用例均已补齐并实测通过。
- `[P3-1..2]` 同批闭环：`PerpetualShortlist.tsx` 在未启用 30 天稳健时向 `evaluateFundingReadiness` 传 `undefined`；`PerpetualAdvancedTools.tsx` 补充 30 天稳健筛选与综合排序口径说明。
- **登记非阻塞 P3**：同时开启上游区间筛选与 30 天稳健且上游区间已将候选全部淘汰（`rangeSelection.pending === 0 && rangeSelection.matching.length === 0`）时，空态文案优先显示 30 天稳健提示而非区间提示（空态仍同时提供「暂闭30天稳健」与「重置筛选」出口，不影响功能与可恢复性）。

## 验收与回退

- **已运行（Windows 原生，未使用 WSL）**：
  - `pnpm check`（5/5 架构与类型检查通过，修复后复跑）。
  - `pnpm lint:ts`（1333 生产文件 + 616 测试文件，0 违规，修复后复跑）。
  - `pnpm build:web`（`web/` 构建通过，`built in 1.31s`，修复后复跑）。
  - 后端与前端永续单测：基线 `3674f829` 通过全部 31 个后端永续单测文件（`test/perpetual/*.test.mjs`、`test/settlement-collector.test.ts`、`test/monitor-perpetual-funding.test.ts`、`test/monitor-perpetual.test.ts`）与全部 20 个前端永续单测文件（`web/test/perpetual/*.test.mjs`）；修复提交 `057181d2` 复跑全部 8 个受影响前后端单测文件全部通过。
  - 原生 Chrome 浏览器双视口验收（`1280×800` 与 `390×844`）：修复后 `057181d2` 全部 5 组 22 例通过（`web/browser/monitor-loading-stability.test.mjs` 3/3、`monitor-loading-spread.test.mjs` 8/8、`monitor-loading-ranking.test.mjs` 3/3、`monitor-loading-scanner.test.mjs` 7/7、`monitor-loading-tabs.test.mjs` 1/1）。
- **未运行**：全量 `pnpm test`、Linux 平台专项检查（交由主线 GitHub CI 把关）；真实交易所外部接口、`probes/`、实盘交易服务与服务器部署（按规则未触碰）。
- **回滚版本**：已核实具备正式包与签名的 [v0.384.0](https://github.com/hxx344/trading-platform/releases/tag/v0.384.0)。本次无 SQLite 结构变更、无凭据或服务端配置文件迁移，直接执行 `sudo bash install.sh --version v0.384.0` 即可无损回退（前端新增本地偏好字段与列配置由旧版安全忽略）。
