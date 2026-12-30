# 全平台深度审查、体验升级与性能优化独立审查记录

**2026-12-31 逃逸缺陷（P1）**　`7ee8141c` 为 Bitget UTA 策略单增加翻页保护时也拒绝了官方的完整数组。旧替身只回分页对象，未覆盖原生套利接收真实格式时的持仓读取中断。见[复现、修复和回归](2026-12-31-bitget-uta-plans.md)及 [L093](../../LESSONS.md#l093查无结论须排除不完整读取与已见反证)。

2026-12-28，R3。审查范围 `066fcea9..8945062b`（初审与三轮增量复核在 `0866969b..440fd8e5` 完成，预验修复与第四轮增量复审在 `a12624ee..96d7abf0` 完成，发版前变基对齐至最新主线 `066fcea9` / `v0.394.1` 并复跑 CrossEx Lighter 与回退规则全套检查；共 18 笔功能修复、性能优化、跨切片集成与审查闭环代码提交，覆盖服务安全基础设施、DEX / VarLighter 执行风控、CEX 跨所 / 原生 / 除息执行器、量化链上与绩效归因、全局前端壳层与监控、交易与链上工作台共 6 大域）。回滚到 [v0.394.1](https://github.com/hxx344/trading-platform/releases/tag/v0.394.1)（亦兼容 `v0.393.1` / `v0.392.2` / `v0.392.1` / `v0.391.2`）。全程无 SQLite 表结构变更或 `user_version` 迁移（仅非破坏性 `CREATE INDEX IF NOT EXISTS` 与连接级 `journal_size_limit`），无 `config.json` / `secrets.json` 顶层契约破坏。

## 涉及路径与风险

- **DEX / VarLighter 执行与风控**（`src/varlighter/{maker-engine,double-maker,orders,scalp-live,engine}.ts`、`src/lighter-signer.ts`、`src/service/{cockpit-wiring,global-risk}.ts`）：风险是撤单无序号误映射、快腿对冲重试无界滑点与重入连打裸 IOC、人工解除关注（`clearLiveAttention`）跨网络核验窗口 TOCTOU 或未终结待核单残留引发迟到裸对冲、强平残腿跨重启失锁及全局急停漏覆盖。
- **CEX 跨所、原生跨所与除息套利**（`src/crossex/{execution,generic-exec,rpi,rebalance,pair-pricing,pricing,market,ledger,service}.ts`、`src/live/{binance,bybit,okx,gate,bitget-uta,hyperliquid}.ts`、`src/exdiv-arb/**`、`src/native-spread/**`、`src/service/l205-*.ts`）：风险是过载限流误判重发双单、在途拒单与已见证据冲突锁死恢复口、小数张精度失真、实盘异常仓位归档漏核远端挂单，以及共享账户跨子库 L205 自豁免吞仓。
- **安全审计、特权交接与灾备恢复**（`src/security/{audit-log,login-throttle}.ts`、`src/service/{take-handoff,import-helper*,update-helper,feishu,service-log,ticker-tape,rollback-rules}.ts`、`src/read-view*.ts`、`deploy/{backup,restore,install*}.sh`）：风险是 `root` 清理 `0770` 交接目录过期残留时被符号链接替换穿越越权删文件（L201）、备份恢复漏锁或漏归档争议目录、只读协商缓存跨会话串味或状态失效滞后。
- **量化链上与绩效归因**（`src/mev/**`、`src/apyx/**`、`src/funding-arb/**`、`src/options/**`、`src/cap-yt/**`、`src/replay/**`、`src/token-regime/**`、`src/var-screener/**`、`src/service/analytics/**`）：风险是 MEV-Share 确定性应用层拒收误挂在途、循环贷多 RPC 错链毒化高水位、自动空单源失效渲染伪 `0 CAP`、跨日不等距夏普方差失真与外部套利多池重复计账。
- **前端全局壳层、监控与交易工作台**（`web/src/**`）：风险是首屏安全弹窗懒加载失灵、预览过期未锁确认按钮、四腿空闲误触急停、切配对残留旧盘口帧、`HTTP 204` 引用复用原地污染、隐藏标签页恢复滞留旧连接态，以及内层懒加载块异常卸载整页应急恢复入口。

## 审查方式与结论

采用作者上下文完全隔离的独立只读审查：在功能集成基线 `R1_SHA`（`91fe8609`，变基后 `e6d4673c`）上按域并行投入 3 名独立只读审查员（`rev-r2-web`、`rev-r3-quant-infra`、`rev-r3-exec`），随后对增量修复依次执行多轮全新上下文隔离复核（`rev-inc-1`、`rev-inc-2`、`rev-inc-3`、`rev-inc-4`），满足 `docs/code-review.md` 第 6 节全部门槛后收口。

### 1. 首轮三路独立审查（`0866969b..91fe8609`，变基对应 `066fcea9..e6d4673c`）

合计检出 **P0 2 项、P1 1 项、P2 4 项、P3 2 项**：

- **`rev-r3-exec`（交易执行与资金安全，P0 1、P1 1、P2 1、P3 0）**：
  - `[P0]` `src/varlighter/maker-engine.ts`：`runOrderHedgeLoop` 在进入 `attentionByPair` 或达 `LIVE_HEDGE_MAX_RETRIES` 后未阻断后续盘口/定时器 tick 重入且 `effSlipBps` 随 `hedgeRetries` 无界膨胀；`stepLivePair` 在 `attentionByPair`/`liveInFlightUnwinds` 激活时未自动撤回在簿 `role === 'open'` 慢腿单；`clearLiveAttention` 缺少对在途锁、未终结慢腿单、远端活跃挂单及未满 `ORDER_EXPIRY_MS` 的 `unknown` 快腿/强平单的 `409` 门禁，放行时未结清部分成交单 `hedgedQty` 与多子号 `hedgeShardQtys` 缓存。
  - `[P1]` `src/crossex/execution.ts`、`src/crossex/rebalance.ts`：旧版 KORU FOK `submit` 与 `executeRebalance` 在已观测到委托/成交证据后收到 `OrderRejected` 时直接抛 `409`，未先落盘 `conflict: true`，导致 120s 后 `handoff-conflict` 恢复口无法开启。
  - `[P2]` `src/exdiv-arb/executor.ts`：实盘 `dismissPosition` 未对非数组 `frontendOpenOrders` 做 fail-closed `503` 拦截，且未在具备远端客户端能力时默认开启远端实仓与挂单核验。
- **`rev-r3-quant-infra`（量化链上、服务基础设施与安全，P0 1、P1 0、P2 1、P3 1）**：
  - `[P0]` `src/service/take-handoff.ts`（调用链含 `import-helper*.ts`、`update-helper.ts`）：`root`（`uid=0`）清理 `0770` 交接目录内过期 `.taken-<uuid>` 目录时在进程内按路径递归 `readdirSync`/`unlinkSync`，存在中间目录被低权限组用户原子替换为符号链接的 TOCTOU 越权删除风险（违反 L201 / D4）。
  - `[P2]` `src/service/ticker-tape.ts`：1s 微缓存 `currentStamp` 未纳入持仓标记配置与符号集，且无 `quotesVersion` 降级分支超过 64 条时未要求引用全等。
  - `[P3]` `src/service/analytics/wiring.ts`、`src/service/analytics/portfolio-metrics.ts`：`drainClose`/`close` 未立即 `invalidateViews()`；公共函数 `annualizedIntervalStats` 未防御性过滤 `days <= 0` 或非有限样本。
- **`rev-r2-web`（前端全局壳层、监控与交易工作台，P0 0、P1 0、P2 2、P3 1）**：
  - `[P2]` `web/src/monitor-perpetual/{perpetual-display,use-perpetual-feed}.ts`：标签页隐藏 `< 30s` 期间未缓冲 `onConnection`/`onError` 跃迁且未取消 `publisher` 待发 200ms 定时器，回前台可能短暂滞留旧连接态或被隐藏前待发帧覆盖。
  - `[P2]` `web/src/ApyxWalletTab.tsx`、`web/src/apyx-loop/FlashLoopBindSection.tsx`：两处内层 `ApyxVaultDeployPanel` `<Suspense>` 缺少局部 `<LazyBoundary>`，分块加载异常会冒泡卸载整页手动绑定与本机应急恢复入口。
  - `[P3]` `web/src/monitor-perpetual/spread-monitor.css`、`web/src/tokens.css`：粘性首列侧缘阴影使用裸 `rgba` 字面量，未提取主题令牌 `--shadow-sticky-left`。

首审同时核实通过的关键不变量：Lighter WASM 撤单签名回验与 `orderIndex === null -> unknown`、主流 CEX `403/408/418/429` 归 `unknown -> uncertain` 防重发、Gate 小数张定点解析、平台 L205 `subOwner` 跨库互锁与停用 `oil` 只读围栏、全局急停对 DEX 双边/M2 的完整覆盖、审计日志单调哈希链与滚动锚点校验、`backup.sh`/`restore.sh` 双锁与 `dir_fd + O_NOFOLLOW` 降权归档、`ReadView` 会话隔离与只读令牌独立脱敏缓存、前端零内联样式与首屏安全弹窗同步静态导入、预览倒计时过期锁及四腿防误停契约。

### 2. 多轮增量修复与隔离复核闭环链

1. **第一轮修复 `a6f957dc`（变基后 `2b79d432`，`FIX1_SHA`）与独立复审 `rev-inc-1`**：
   - `a6f957dc` 逐项修复首审全部 9 项发现并补齐 7 个测试文件的失败路径回归。
   - `rev-inc-1` 独立复审 `91fe8609..a6f957dc`：**核销 8/9 项（P0=0, P2=0, P3=0）**，检出 **P1 1 项**：`clearLiveAttention` 在 `hasSlowOpenOrder` 与 `Promise.all([readSlowPosition, readHedgePosition])` 两段网络 `await` 期间未持有 `pairActionLocks.add(pairKey)`，且返回后写盘前未复验现场基线。
2. **第二轮修复 `f2524461`（变基后 `6cf85256`，`FIX2_SHA`）与独立复审 `rev-inc-2`**：
   - `f2524461` 为 `clearLiveAttention` 补齐 `trackLiveTask` 排空管理、`pairActionLocks` 跨 `await` 互斥锁、写盘前基线复验及 4 组并发失败路径断言。
   - `rev-inc-2` 独立复审 `a6f957dc..f2524461`：**核销 `#110 P1` 跨 `await` 持锁与基线复验**，检出 `f2524461` 为兼容 L091 待核单新增的 `isZeroFillPendingReconcile` 豁免分支存在 **P0 1 项**（未向远端强验 `queryOrderStatus` / `fetchSlowFillsWindow` 零成交终态且保留未终结单在队，存在迟到查回成交盲发裸 IOC 与带底仓 `preOrderSlowPosQty` 无限重锁风险）。
3. **状态机对齐方案与第三轮修复 `440fd8e5`（变基后 `68a43a84`，`FIX3_SHA`）及高深度复审 `rev-inc-3`**：
   - 按 `docs/code-review.md` 第 6 节停下对齐核心状态机不变式：`clearLiveAttention(pairKey)` 成功移除 `attentionByPair[pairKey]` 后，`liveOrdersByCloid` 中该配对必须 **100% 清空归档（零残留未终结单）**；任何无法在持锁期内（且严守 L091 先查单/查成交/查活跃列表、最后现读双腿实仓顺序）向远端证明权威零成交终态的未终结单，一律 `409` fail-closed 拒绝。
   - `440fd8e5` 纳入 `cancel:<cloid>` 锁检查与 `reconcileSingleLiveOrderBody` 非 `force` 定时分支遇锁让路，实现持锁期远端零成交终态强制取证与提交事务内 `finalizeLiveOrderIfSettled` 原子归档出队，并补齐 `cancel` 锁、在簿 `working: true`、崩溃恢复远端已成交零裸 IOC 及带非零底仓缩放归档回归测试。
   - `rev-inc-3` 高深度独立复审 `f2524461..440fd8e5`：**通过（`P0=0, P1=0, P2=0, P3=0`）**。
4. **首轮云端预验 CI 修复 `96d7abf0`（变基后 `a7163001`，`FIX4_SHA`）、第四轮独立复审 `rev-inc-4` 与第五轮修复 `8945062b`（`FIX5_SHA`）**：
   - 云端预验 Run `52151863972`（`install_full=true`）一次通过 `install (all)`、`watch`、5 片 `web-browser` 与全部 9 组 `platform-systemd`，并在 `check` 及全量单测分片检出 `as-unknown-as-baseline`、极简旧库缺 `jobs.created_at` 列、`#259` 无号候选与 `#106 P1` 直接证据区分、`native-spread/details` 300ms 微缓存禁负缓存与虚拟时钟门控及 3 处测试边界对齐问题；`96d7abf0`（变基后 `a7163001`）予以逐项修复。
   - `rev-inc-4` 独立复审 `eae9ef64..96d7abf0`：核实 8 项改动无回归，检出 **P1 1 项**（`maker-engine.ts` `loadPersistedLiveState` 逐字段构造 `LiveInFlightUnwind` 时 `slowVenue` 漏掉 `'xyz'` 导致重启后 L205 场所锁漂移为 `'entropy'`）与 **P2 1 项**（`rebalance.ts` `resolvePendingRebalance` 满 120s 兜底未排除本轮 `lookup()` 查回合法非终态 `OPEN` 活单），并提醒对齐最新主线 `v0.394.1`（`066fcea9`）的 `rollback-rules.ts`。
   - `8945062b`（`FIX5_SHA`）通过 `isMakerSlowVenue` + `normalizeMakerSlowVenue` + `parseMakerPairKey` 完整保留 `'xyz' | 'hl' | 'entropy'` 未决强平场所锁（并收紧 `Number.isSafeInteger(u.slowClientId)`），在 `resolvePendingRebalance` 增加 `!sawNonTerminal` 保护合法非终态活单，补充两项 R3 单测，并变基合入 `origin/main` `v0.394.1`（`ROLLBACK_KNOWN_RELEASES_THROUGH = 'v0.394.1'`、`ROLLBACK_UNPUBLISHED_TAGS` 收录 `'v0.393.0,v0.394.0'`，保留 CrossEx Lighter `publicAdapter` / `lighterOrderIssue` 与本批 `supportsQuote` / `rebalancePositionVersion` 全套契约）。

## 验收

- **已运行（Windows 原生）**：
  - `pnpm check`（TypeScript 双工程全量检查 + 5 项中止信号/架构边/依赖方向/CrossEx 静态与模板拒绝提示守卫，5/5 通过）；
  - `pnpm build:web`（2,463 模块生产构建通过，`MonitorPerpetual.css` 按需独立分包）；
  - 核心守卫与模块装配隔离套件：`test/architecture.test.ts`、`test/boundaries.test.ts`、`test/contract.test.ts`、`test/web-css.test.ts`（24/24 通过），`--test-isolation=none test/executor-modules.test.ts`（21/21 通过）；
  - 后端新增审计/性能与受影响核心回归集：VarLighter 全套 7 文件（181/181 通过）、CrossEx / ExDiv / L205 / 部署硬化 / 行情条 / 归因性能等回归集及 `test/perpetual` 全集（425/425 通过）；
  - 前端单测 `web/test` 全集 73 文件（724/724 通过）；
  - 无头 Chrome Playwright 跨切片浏览器验收（`loading`、`overview`、`monitor`、`crossex-portfolio`、`hynix`、`mev`、`cap-yt`、`exdiv-bitget-koru`、`analytics`、`funding-arb`、`apyx-vault-deploy` 等 `1280×900` / `390×844` 视口，零控制台错误、零 CSP 违规、零内联样式）；
  - `git diff --check origin/main..HEAD`（0 空白或 CRLF 行尾污染）。
- **未运行（交由云端 Linux CI 与发布门禁）**：
  - 未连接任何真实交易所、链上 RPC 或实盘账户，未触碰凭据与服务器（按项目红线全程使用离线替身与临时隔离数据库验收）；
  - 依赖 Linux 内核 `flock` / `setpriv` / `O_NOFOLLOW` / 预编译 `lighter-signer.wasm` 的 POSIX 专项、ShellCheck、5 片全量单测、5 片全量浏览器、完整顺序安装与灾备演练（`install_full=true` 含 `deploy/test-backup.sh`）及 9 组真实 `platform-systemd` 服务迁移升级验收，统一由 GitHub Actions 预验 CI、主线 CI 与签名发布工作流执行把关。
