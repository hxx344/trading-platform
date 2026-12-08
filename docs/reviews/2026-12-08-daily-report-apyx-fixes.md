# 日报专项修复、DEX 轻量摘要与 Apyx 旧钱包/资金费防抖三轮独立 R3 审查记录

2026-12-08，**R3 高风险**（涉及 Apyx 热钱包磁盘校验与受控清理边界、`strc_funding_extreme` 告警状态机防抖、DEX 跨进程摘要只读路由与健康巡检重启抑制，以及 AI 日报跨所持仓/海力士跨所抵消/0 笔资金流/永续健康度/崩溃循环日志过滤）。

- **提交范围**：`8b1bf98a..2556410d`（已无冲突变基至 `origin/main` `v0.219.0`；首轮/二轮/三轮审查基线原提交为 `23a06628` → `b7b56513` → `697394d1`，变基后对应 `e1d9146f` → `f39cbb8b` → `2556410d`）
- **改动文件（21 个）**：
  - DEX 与健康巡检：`src/varlighter/engine.ts`、`src/dex/host.ts`、`src/service/health-watch.ts`
  - AI 日报采集、提示词、卡片与页面：`src/daily-report/{schema,collector,prompt,card}.ts`、`src/service/daily-report-wiring.ts`、`web/src/DailyReportPage.tsx`、`docs/daily-report.md`
  - Apyx 钱包受控清理与 STRC 资金费防抖：`src/apyx/{wallet,exec-engine,model,strc,alerts}.ts`、`web/src/ApyxWalletTab.tsx`
  - 回归与失败路径测试：`test/{daily-report-collector,dex-service,observability,apyx-alerts,apyx-exec}.test.ts`
- **回滚版本**：`v0.219.0`（`sudo bash install.sh --version v0.219.0`）。无数据库结构迁移，无配置项不兼容变更；旧版 DEX 进程若未升级仍可通过 `404` 自动回退至原 4 路只读视图。

## 关键设计与安全边界

1. **DEX 轻量摘要与升级期重启降噪**：
   - `src/varlighter/engine.ts` 新增 `reportSummary()`、`src/dex/host.ts` 暴露 `GET report-summary`，将日报对 DEX 的 4 路重型视图请求合并为单次轻量读取，避免 3s 超时触发 `unavailable`；`daily-report-wiring.ts` 仅在收到 `404` 时回退旧 4 路接口，断连/超时/5xx 直接返回 `null` 不放大负载。
   - `src/service/health-watch.ts` 在 `build` 变更且非崩溃退出（`!status.crash`）时抑制 DEX/行情重启告警误报，真实崩溃或同版本重启仍保留告警。
2. **跨所持仓、海力士跨所抵消与 0 笔资金流口径**：
   - `asset.positions` 传入 `{ wait: true, waitMs: 4_500 }`（配合 `POSITIONS_TIMEOUT_MS = 5_500`），并区分 `loadingScopes` 与交易所能力边界 `unsupportedScopes`，不再将 `unsupported` 计入 `staleOrErrorScopes`。
   - 海力士 `hynix.balance.venues` 按判别联合投影，完整保留 `crossOffsets` 与 `offsetBalanced: true`（已确认线上 `v0.215.0` Binance `SKHYUSDT` 150 多头与 Variational 对冲归零），去掉非 `paired` 行上无意义的 `null` 字段。
   - 资产净值日变动补充 `cashFlowStatus: 'recorded' | 'none' | 'incomplete' | 'missing'`，区间内 0 笔已登记资金流在提示词、飞书卡片与前端页面一致展示为 `0.00`，而 `incomplete`/旧记录仍保持 `待核实`/`--`。
3. **永续监控健康度与问题日志启停配对**：
   - `projectPerpetualMonitor` 严格区分 `stopped`、`all_live` 与 `degraded`，仅在 `running === true && status === 'live' && liveExchangeCount === exchangeCount > 0 && degradedVenues.length === 0` 时标记 `all_live` 并折叠长尾冷门盘口静默提示为 `tailInactiveBookCount`。
   - `summarizeProblemLogs` 按时间升序将 10 分钟窗口内前置正常退出（`【服务停止】收到停止信号，正常退出`）与 `【服务启动】` 1:1 配对折叠，同时保留 `pairCutoff..cutoff` 区间内的 `stop` 与 `start` 作为跨 24h 边界配对上下文；未配对的 `【服务启动】`（如 OOM/SIGKILL 崩溃循环）与含故障关键词的日志严格保留。
4. **Apyx 旧版 `apyx-wallet.json` 严格拒载 + 受控清理与 STRC 资金费防抖**：
   - `validWalletObject` 保持 fail-closed 不降级；新增 `diagnoseInvalidWalletObject` 给脱敏迁移提示（不泄露私钥或 RPC URL）；`ApyxExecEngine.resetWallet` 仅在 `isDiskWalletInvalid()` 实时复核磁盘文件确属无效/地址冲突、确认口令为 `REMOVE_INVALID_WALLET` 且通过全部活跃订单/持仓/对冲/在途交易拦截检查后才允许清理；`stateView().wallet.invalidFilePresent` 与前端 `ApyxWalletTab` 对齐，未加载的有效钱包绝不展示清理按钮且拒绝 `409 wallet_changed`。
   - `StrcVenueQuote` 新增 `fundingUpdatedAt`，`strc_funding_extreme` 武装态要求连续 2 个 `fundingUpdatedAt` 推进的新鲜样本才确认触发，过滤整点结算瞬时毛刺；恢复通知保持单次即时推送。

## 独立只读审查记录

- **首轮独立 R3 审查（主档高深度模型，`origin/main..23a06628`）**：
  - 确认 `src/apyx/wallet.ts`、`src/varlighter/engine.ts`、`src/dex/host.ts`、`src/service/health-watch.ts`、`asset.positions` 与海力士 `crossOffsets` 投影边界正确。
  - 发现 **3 项 P1**、**4 项 P2**：
    - `[P1-1]` `resetWallet` 仅凭 `!this.wallet && hasApyxWalletFile` 放行 `REMOVE_INVALID_WALLET` 可能误删未加载/L207 替换后的有效钱包；
    - `[P1-2]` `projectPerpetualMonitor` 在停止态或单所盘口停滞时可能误报 `all_live` 并隐藏 `state`/`message`；
    - `[P1-3]` 无条件折叠无故障词 `【服务启动】` 会掩盖 OOM/SIGKILL 崩溃重启循环；
    - `[P2-1]` DEX `report-summary` 返回 `null`（断连/超时）时仍回退 4 路重 IPC；
    - `[P2-2]` `strc_funding_extreme` 按价格 `updatedAt` 去重可能因价格刷新而自确认；
    - `[P2-3]` `web/src/DailyReportPage.tsx` 在 0 笔已登记资金流时仍渲染 `--`；
    - `[P2-4]` 补齐上述失败路径与边界单测。
  - 全部 7 项在 `b7b56513`（变基后 `f39cbb8b`）闭环修复。
- **二轮增量只读复审（`flash` 模型，`23a06628..b7b56513`）**：
  - 确认 P1-1、P1-2、P2-1、P2-2、P2-3 及对应测试真实闭环，共享契约调用方无回归；
  - 发现 **1 项 P1**（`src/daily-report/collector.ts:372` 跨 24h 边界仅保留窗口前 `stop` 未保留窗口前 `start`，若窗口前已完成 `stop+start` 可能导致旧 `stop` 未消费并误吞窗口后 10 分钟内未配对 OOM 启动）。
  - 在 `697394d1`（变基后 `2556410d`）修复并补充独立场景 D2 失败路径测试。
- **三轮增量只读复审（`flash` 模型，`b7b56513..697394d1`）**：
  - 核实跨 24h 边界 `stop`/`start` 消费与窗口隔离语义及场景 D2 断言有效，结论 **P0 = 0、P1 = 0、P2 = 0**，通过。

## 已运行

- 本机 Windows 原生（均在无冲突变基至 `origin/main` `v0.219.0` 后的最新提交 `2556410d` 上实跑通过）：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - `node deploy/component-digests.mjs .`（通过，无跨服务模块引用泄漏）
  - `node --test --test-reporter=dot test/daily-report-collector.test.ts test/daily-report-card.test.ts test/daily-report-service.test.ts test/observability.test.ts test/dex-service.test.ts test/apyx-alerts.test.ts test/apyx-page.test.ts test/apyx-vault-deploy.test.ts test/apyx.test.ts test/varlighter.test.ts`（全部通过）
  - `node --test --test-reporter=dot --test-name-pattern="旧版 apyx-wallet|resetWallet 失败路径" test/apyx-exec.test.ts`（2/2 通过）

## 未运行（交由 Ubuntu CI 验证）

- Windows 不支持的 POSIX 权限/`symlink`/`fsync`/`flock` 单测、`deploy/test-install.sh`（8 组）与 `deploy/test-platform-systemd.sh`（9 组真实 systemd 服务验收），以及全仓 Playwright 浏览器回归，推送后由 GitHub Actions `ci.yml` 与 `release.yml` 在 Ubuntu 上验证。
