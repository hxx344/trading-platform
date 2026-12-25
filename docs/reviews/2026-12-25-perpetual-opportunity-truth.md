# 合约价差真实性筛选、2万U往返深度与秒级持续性

2026-12-25，R2。发布基线 `8a74b2e7`（`v0.383.0`），功能范围 `8a74b2e7..0dcc2fc3`。先从主线 `a376a183`（`v0.381.1`）开独立工作树开发与完成两轮隔离审查，主线推进至 `8a74b2e7` 后无冲突变基对齐，并按 `v0.383.0` 新增写路由门禁补齐只读深度复核路由登记。未带入本机其他分支提交。仅改动公共只读行情、筛选、内存有界缓存与前端展示，不改下单/执行器、凭据、SQLite 结构及 `deploy/`。

## 审查轮次与范围

- **首轮独立只读审查**（R2，上下文隔离）：覆盖功能基线 `a376a183..40499fdf`（变基等价提交 `e2078134`，54 文件），涉及 11 所 L1 `bidSize`/`askSize` 归一化、`reduceOnly`/`reduceOnlyAt`、同名异币异常熔断、同快照 50 档 `roundTrip` 往返深度、手自动双通道深度池、1 秒持续性环形缓冲、2 万 USDT 后台有界深度复核器与 `POST /api/monitor/perpetual/depth-verify`、IPC `capabilities.backgroundBooks`、前端真实性偏好持久化、CrossEx 4/5 所 2 万 USDT 预设、深度列与短名单联动。结论：`P0=0`，`P1=5`，`P2=4`。
- **修复与增量复审**（R2，另起独立只读子代理，上下文隔离）：覆盖修复增量 `40499fdf..74b9ffa3`（变基等价提交 `8b65fc0c`，24 文件）及对应调用方与失败路径单测。结论：**`P0=0`，`P1=0`，`P2=0`**，通过 R2 合入门槛。
- **变基对齐补充自审**（`0dcc2fc3`，4 文件）：按 `v0.383.0` AST 写路由策略门禁将只读查询 `POST /api/monitor/perpetual/depth-verify` 登记到 `MONITOR_WRITE_ROUTES`（`src/monitor/http.ts`）、`src/security/write-route-policy.ts`（`exempt`）与 `test/security-audit.test.ts`，同步更新 `docs/monitor.md` 回滚基线为 `v0.383.0`。

## 审查问题闭环

- `[P1-1]` 1 秒短期持续性在默认 60 秒前端质量轮询下持续判定陈旧：新增快慢双频轮询（`refreshIntervalMs` / `setRefreshInterval`，开启短期门槛时切至 10 秒），服务端隔离 `>10s` 陈旧 `shortTerm` 并写入单对 `reportAt`，`isShortTermFresh` 将服务端采样连续性（`<=10s`）与前端轮询宽限窗口（25s / 75s）解耦。已补单测回归。
- `[P1-2]` 同币种非 USDT 合约（如 USDC/USDC）在未开启 `crossCurrency` 时缺少 FX 导致盘口一档金额误判为空：由 `needsTopBookFx` 驱动 `usePerpetualFx`，`createPerpetualRankingSelector` 只要收到 `fx` 即追踪版本与过期时间，`QuoteDetails` 透传 `fx` 与 `quoteCurrencyFx`。已补单测回归。
- `[P1-3]` 修改手动费率覆写后后台深度缓存仍返回旧手续费净收益：`perpetual-depth-verify.ts` 命中缓存时通过 `projectEstimateWithOverrides` 实时重算净收益且不污染缓存，扩展 `pairTakerFees` 支持 `TakerFeeQuote`，前端 `overridesKey` 变化时丢弃旧 `verified` 缓存。已补单测回归。
- `[P1-4]` 跨稳币（如 USDT vs USDC，含 Hyperliquid 预设）在 1 秒持续性中缺少观测导致常驻 `pending`：`perpetual-persistence.ts` 对跨稳币组合持续记录 1 秒资金费样本，并用新鲜 `lastFx` 换算价差（缺汇或过期按 `NaN` 失败封闭）；前端短名单/扫描器/质量展示按 `pairQualityShortTerm` 统一读取短期持续性（历史质量仍保持同币种严格校验）；非资金费模式缺 `ratio` 直接拒收而非永久 `pending`。已补单测回归。
- `[P1-5]` 后台 2 万 USDT 深度复核与质量轮询受队头阻塞，且轮换出批后状态抖动：`AUTO_DEPTH_VERIFY_EXCHANGES` 与 `REST_DEPTH_EXCHANGES` 一致并通过单测锁定；`selectDepthVerifyPairs` 与 `selectQualityPairs` 优先选入可复核候选；`mergeDepthVerifyReport` 保留未过期但轮换出批的状态条目（上限 200）防止振荡；`MonitorPerpetual.tsx` 提升状态供短名单共享 `depthReport`；纯 WS 交易所在开启深度核验门槛时明确拒收。已补单测回归。
- `[P2-1..4]` 全部同批修复并复核：纯 WS 交易所提前在写入租约前拦截；为 `reset()`/`stop()` 增加单调 `generation` 与 `AbortSignal` 传递以阻止在途 `verifyOne()` 回写陈旧结果；`PerpetualStatusNotices.tsx` 拒绝计数扣除 `truthPending`；`reduceOnlyMetadata` 补默认 `now = Date.now()` 并统一 `PerpetualAdvancedTools.tsx` 与 `docs/monitor.md` 文案口径。

## 验收与回退

- **已运行（Windows 原生，未使用 WSL）**：
  - `pnpm check`（5/5 架构与类型检查通过，含变基与 `0dcc2fc3` 后复跑）。
  - `pnpm lint:ts`（1332 生产文件 + 615 测试文件，0 违规，含变基与 `0dcc2fc3` 后复跑）。
  - `pnpm build:web`（`web/` 构建通过；变基与 `0dcc2fc3` 未修改 `web/`，复用 `74b9ffa3` 通过结果）。
  - 后端与共享单测 17 文件全部通过（`test/perpetual/{persistence,depth-verify,execution,quality,spreads,funding-history,market-metrics,paper,price-history,scanner-data}.test.mjs`、`test/monitor-perpetual-depth.test.ts`、`test/monitor-perpetual.test.ts`、`test/market-ipc.test.ts`、`test/market-monitor.test.ts`、`test/monitor-shared-reads.test.ts`、`test/monitor-web.test.ts`、`test/security-audit.test.ts`；变基后已复跑安全审计、`monitor-web`、`persistence`、`depth-verify` 与 `truth-filters`）。
  - 前端单测 `web/test/perpetual/*.test.mjs` 全部 20 个测试文件通过。
  - 原生 Chrome 浏览器替身双视口验收（`1280×800` 与 `390×844`）：`web/browser/monitor-loading-spread.test.mjs` 与 `web/browser/monitor-loading-scanner.test.mjs` 15/15 通过。
- **未运行**：全量 `pnpm test`、Linux 平台专项检查（交由主线 GitHub CI 把关）；真实交易所外部深度接口、`probes/`、实盘交易服务与服务器部署（按规则未触碰）。
- **回滚版本**：已核实具备正式包与签名的 [v0.383.0](https://github.com/hxx344/trading-platform/releases/tag/v0.383.0)。本次无 SQLite 结构变更、无凭据或服务端配置文件迁移，直接执行 `sudo bash install.sh --version v0.383.0` 即可无损回退（前端新增本地筛选偏好键与深度列由旧版安全忽略）。
