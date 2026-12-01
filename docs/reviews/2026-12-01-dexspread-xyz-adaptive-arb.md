# DEX 价差 XYZ 场所接入及自适应套利审查

2026-12-01，R3（接入 Hyperliquid HIP-3 `xyz` 场所、新增自适应套利模块 `arbConfig` 与 `parallel_ioc` 并发保护 IOC、复用 `v0.137.1` `agent-proof.ts` 授权缓存整合并发下单核对、修改实盘开仓守卫/单切片平仓及 `unifiedAccount` 共享保证金/账本去重）。基线 `715463f`（`v0.140.0`），目标发布 `v0.141.0`，回滚版本 `v0.140.0`（**强制前置条件：回滚前必须先平清全部 `xyz` 实盘持仓并结清所有 `opening` / `closing` / `stuck` 切片**）。

范围（相对 `715463f`）：

- 新增：`src/varlighter/arb-adaptive.ts`、`test/dex-arb-adaptive.test.ts`、`web/src/varlighter/VarLighterArb.tsx`、`web/src/varlighter/varlighter-arb-form.ts`、`web/test/varlighter-arb-form.test.mjs`
- 修改：`src/varlighter/{accounts,backtest,engine,entropy-exec,feeds,lighter-private,live,livekeys,model,orders,plan,replay-worker,stats,strategy,views}.ts`、`src/dex/{host,ipc}.ts`、`src/read-token.ts`、`test/dex-live.test.ts`、`web/src/{api,route-parse}.ts`、`web/src/varlighter/{VarLighterAccounts,VarLighterLive,VarLighterPage,VarLighterReady}.tsx`、`web/src/varlighter/{varlighter-form,varlighter.css}`、`web/test/varlighter-form.test.mjs`、`scripts/dev-varlighter.ts`
- 文档：[dexspread.md](../dexspread.md) 第 37 节、[frontend.md](../frontend.md)、[live-results.md](../live-results.md)、本审查记录；没有 `varlighter.sqlite` 库表结构改动。

五轮独立只读审查（每轮新开 `research` 子代理，上下文隔离；第 5 轮发现的 P1/P2 修复并通过本地全量核验后，按用户指示不再追加第 6 轮复审直接收口发布）：

1. **第 1 轮（变基前双线并审）**：前端与预览脚本审出 `0 P0 / 3 P1 / 5 P2 / 3 P3`；后端审出 `0 P0 / 2 P1 / 3 P2 / 4 P3`。
2. **第 2 轮复核**：关闭第 1 轮 15 项中的 14 项；第 4 项（`parallel_ioc` / `beforeSend`）露出新缺陷，结论为 `0 P0 / 1 P1 / 1 P2 / 0 P3`。
3. **第 3 轮复核**：审出 `1 P0 / 1 P1 / 1 P2 / 0 P3`（`checkEntropy` 共用全局 `++agentAttempt` 与 `orders.ts:204` 前置 `beforeSend`）。按 `docs/code-review.md` 第 6 节重对齐并补齐端到端/P1 回归测试。
4. **第 4 轮复核**：确认变基前实现达到 `0 P0 / 0 P1 / 0 P2`（1 条测试 mock 时机 P3）。随后基线推进至 `origin/main` `715463f`（`v0.140.0`），重规划变基并与主线 `v0.137.1` `agent-proof.ts`（第 34 节）、`scalpBacktest`、`RecordingView` 与 `binance-ticks` 无缝整合，同时修复 `signalClose(..., positionId?)` 兼容单切片与多切片平仓及 R4 P3 mock 时机。
5. **第 5 轮独立审查（变基后全量 `git diff origin/main`）**：核实全部整合路径后发现 **`0 P0 / 1 P1 / 2 P2 / 4 P3`**；上述 P1 与两项 P2 已全部修复并补单测验证。

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1-FE P1 | `GLOBAL_FIELDS` 始终渲染/提交 `xyzFeeBps`，连旧后端保存全局参数被拒 | 已修：`globalFields` 按 `'xyzFeeBps' in current` 过滤并在缺失时省略（兼容 `v0.140.0`） |
| R1-FE P1 | `arb/backtest` 未传 125s `timeoutMs` 且未进 `api.ts` 只读 `query` 白名单 | 已修：`api.ts` 正则加入 `arb/backtest`，`VarLighterArb.tsx` 传 `timeoutMs: 125_000` |
| R1-FE P1 | `selectedVenuePnlCurve` 筛选 `xyz` 时标题误标为「每日交易盈亏」 | 已修：扩展判断 `venue === 'entropy' \|\| venue === 'xyz'`，统一累计净盈亏标题 |
| R1-FE P2/P3 | 漏 `ARB_MAX_PAIRS = 50` 校验、`btSymbol`/保存同步、390px 工具栏溢出、文案与表单单测缺口 | 已修：补 `ARB_MAX_PAIRS` 校验、同步逻辑（含 L089 保护）、CSS 与 `varlighter-arb-form.test.mjs`/`varlighter-form.test.mjs` |
| R1-BE P1 | `src/dex/ipc.ts` `POST arb/backtest` 错用 10s 超时且抛 `DexOutcomeUnknown` | 已修：`ipc.ts` 为 `arb/backtest` 启用 120s `DEX_BACKTEST_TIMEOUT_MS` 及 504 `dex_timeout` |
| R1-BE P1 | `closing` `siblingPending` 未排除 `stuck` 兄弟切片导致永久阻塞减仓/止损 | 已修：过滤 `other.state !== 'stuck' && other.state !== 'closed'` |
| R1-BE P2 | `commitLiveSettings`/`rebuildPairs` 等未清 `arbSnapshots`；`committedSinceRead` 用正向 `.find`；`externalBlock` 漏 `'xyz'` | 已修：配置/目录更新均 `arbSnapshots.clear()`；取最大 `confirmAt`（`latestOpenConfirm`）；`externalBlock` 将 `'xyz'` 映至 `'entropy'` |
| R2 P1/P2 & R3 P0/P1/P2 | `openGuard` 范围误伤 `sendHedge`、`anyPassedBeforeSend` 跨腿竞态、全局 `agentAttempt` 并发覆盖与 `orders.ts:204` 前后序及端到端单测 | 已修：新增 `SendSpec.openGuard` 与 `anyPassedBeforeSend`；变基整合后直接复用第 34 节 `agent-proof.ts`（`checkEntropy` 缓存 + `flight` + `deniedSeq`）并覆盖 `xyz`/`arbConfig`；重构 `orders.ts:204` 与 WS 守卫并补端到端与 P1 回归单测 |
| R4 P3 | `dex-arb-adaptive.test.ts` `holdNextRole` mock 在 `await` 后读取外部 `roleMode` | 已修：在 `await` 前快照 `const roleAtStart = roleMode;` |
| R5 P1 | 样本不足回退 `allStats` 时 `computeAdaptiveParams` 把 `snapshot.regime` 写成 `'all'`，与 `engine.ts:999` / `backtest.ts:144` 请求时段比较恒失配，造成每次 BBO/5s 样本穿透 300s 缓存并放大 EMA 步频 | 已修：`arb-adaptive.ts` `failSnapshot` 与返回快照统一保留请求时段 `regime`（保留 `fallback: boolean`），`smooth` 改为 `previous?.ready && previous.regime === regime && previous.fallback === fallback`；补回退期平滑与 `samplesSpaced` 300s 缓存命中单测 |
| R5 P2 | `engine.ts:2462-2468` `updateSettings` `MAX_DEPTH_MARKETS`（10 腿）校验漏计 `arbConfig.pairs` | 已修：`legsOf` 纳入 `arbConfig.enabled ? arbConfig.pairs : []`，并补 11 腿超限拒绝/无关保存放行单测 |
| R5 P2 | 审查记录文件尚未对齐 `715463f`/`v0.140.0`、第 37 节与最终结论 | 已修：即本更新 |
| R5 P3 (4 项) | `readiness()` 未列纯 `arbConfig` 配对与 `'xyz'`；`prepare` 与 `firstLegProblem` 在 `lighter\|xyz` `parallel_ioc` 上所查 `first` 腿不对称；`parallel_ioc` 反向 `sendHedge`/`flatten` 遥测 `signalAt` 回落；`backtest.ts:140` `clipCooldownSec < 3` 未套实盘 3s 下限 | **不改，登记**：均不影响核心下单/平仓风控（`readiness` 不挡下单门禁，`settle` 按 `hedgeLimit` 对冲，`clipCooldownSec < 3` 回测轻微乐观已在前轮登记） |

第 5 轮审查者核实无问题的内容：

- `agent-proof.ts` 整合：`pairUsesEntropy`（`isHyperliquidVenue`）、`entropyOrdersExpected()`（覆盖 `arbConfig` 与 `xyz`）、`updateArbConfig` 启用预热、`venueProblem(LiveVenue)`、`traderFor`/`liveTrader` 接入 `checkEntropy` 与 `nextHlNonce`；主线 `scalpBacktest`、`binance-ticks`、`RecordingView` 与 `stopConfirm` 完整保留。
- 执行状态机与发单链路：`signalClose(..., positionId?)` 兼容单/多切片隔离；`parallel_ioc` 双槽 `saveLiveIntent` 事务、重启 `Promise.allSettled` 对账、`openGuard`/`anyPassedBeforeSend`、`orders.ts:204` 与 WS 双重守卫、`siblingPending`（排除 `stuck`/`closed`）、`committedSinceRead`、`unifiedAccount` 对半保证金与曲线/余额去重、非 `growthMode` 10× 拦截与因果回测顺序。
- 接口与前端安全：写接口走会话 + CSRF 边界，`GET /api/varlighter/arb` 受限于 `portfolio` 只读令牌（`512 KiB`、`noFetch`）、`arb/backtest` 120s/504；`VarLighterPage`/`VarLighterDetail` 与 `VarLighterArb` 共存、旧后端缺 `xyzFeeBps` 降级兼容、零内联 `style` 与 L089 保护。

已运行：

- 在最后一次源码/测试改动后通过：
  - `pnpm check`：通过（`24.6s`，`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）。
  - 核心与前端 8 组回归测试（`test/{dex-arb-adaptive,varlighter,dex-live,dex-orders,dex-livekeys,agent-proof}.test.ts`、`web/test/{varlighter-arb-form,varlighter-form}.test.mjs`）：全部通过（`exit 0`，`29.9s`）。
  - 其余 18 组关联测试（`test/{dex-accounts,varlighter-local,dex-service,dex-fast-pipeline,dex-spread-hotpath,dex-order-bench,dex-scalp,dex-binance-ticks,dex-hyperliquid,dex-keys,dex-entropy-cost,dex-lead,dex-lighter-signer,dex-ticks,http,asset-dex-spread}.test.ts`、`web/test/{api,live-resource}.test.mjs`）：全部通过（`exit 0`，`14.1s`）。
- 最后一次前端与预览改动（`web/`、`scripts/dev-varlighter.ts`）定稿后通过（后续仅改动服务端 `arb-adaptive.ts`/`engine.ts` 计算与限额逻辑及 `.test.ts`）：
  - `pnpm build:web`：通过（`817ms`）。
  - 本地替身服务浏览器验收（`node scripts/dev-varlighter.ts --port 4733`，`1280×800` 与 `390×844`）：详情见 [frontend.md](../frontend.md)。
- 变基前运行过 `test/read-token.test.ts`：除第 264 行在 Windows NTFS 下按预期报 POSIX 权限 `0o666` (`438`) `!== 0o600` (`384`) 外其余全部通过；变基整合后交由 GitHub Actions `ci.yml` 的 Ubuntu runner 完整运行核验。

未运行：

- 针对最后一次 R5 P1/P2 修复未再启动第 6 轮独立只读审查（按用户指令不再追加复审，仅改动 `arb-adaptive.ts` 时段键、`engine.ts` `updateSettings` 10 腿计数与对应测试并已本地跑通全部 26 组测试 + `pnpm check`）。
- 完整全仓测试与 Linux 安装/`systemd`/POSIX 文件权限检查（随本次推送在 GitHub Actions `ci.yml` 的 Ubuntu runner 上运行核验）。
- 真实 Hyperliquid 主网/`xyz` 实盘下单、非 `growthMode` 在线开关变更及 `unifiedAccount` 实盘保证金对账（见 [live-results.md](../live-results.md)）。
