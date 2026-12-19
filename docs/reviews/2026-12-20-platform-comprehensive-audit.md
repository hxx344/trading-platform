# R3 独立审查记录：全平台全面深度代码审查、性能稳态优化与交易员 UX 升级

- **日期**：2026-12-20
- **目标版本**：`v0.334.0`（回滚基线：**`v0.333.0`** / `9af404e2`，全量数据与配置向后兼容，无破坏性 SQLite 迁移）
- **风险等级**：**R3**（覆盖核心执行引擎与 8 大实盘连接器、CrossEx 跨所与自动调仓、Apyx 金库 CoW/Kyber/Morpho 循环贷与共享 L205、双腿策略矩阵与除息套利、VarLighter/DEX 实盘与守卫、MEV/Chain-Arb、全局急停/Step-Up 2FA/只读脱敏、运行时停服与 `deploy/*.sh` 灾备安装脚本、数据链路与 SQLite 性能、以及前端全栈与交易员 UX）
- **提交与评审链**：
  - 初始只读全仓审计基线：`93ebcf2b`（`v0.330.0`）
  - 预变基功能基线 **`R1_SHA`**：`e3932cf4`（批次一 10 提交 + 批次二 11 提交，覆盖 5 大域全量修复与跨边界收口）
  - 预变基首轮复审修复 **`FIX1_SHA`**：`b44b2030`（3 笔独立增量修复，清零首审全部 2 P0 / 20 P1 / 19 P2 / 3 P3 主体）
  - 预变基终轮修复 **`FIX2_SHA`**：`578e1568`（定点清零第 2 轮增量复审残留 2 P1 + 2 P2）
  - 变基对齐主线 `origin/main`（`9af404e2` / `v0.333.0`）后核验基线：**`121e4796`**（25 笔提交线性重放，100% 保留主线 `v0.331.0` 期权允许让步、`v0.332.0` CrossEx 金额分批折算、`v0.333.0` 期权平仓对手价 IOC 与跟价超时原因，及本次全量修复）
  - 最终覆盖提交范围：**`9af404e2..88ca6bd0`**（含文档回填 `c2037c5b` 与 Linux CI 预验暴露 7 项回归/测试定点修复 `88ca6bd0540587ae67a5825ae8a96672e2c759d5`）

## 1. 全仓 5 大域审查覆盖与主要改动摘要

1. **核心执行引擎与 8 大实盘连接器（`src/legs/executor.ts`、`src/dual-leg/`、`src/core/`、`src/live/`、`src/vendor/variational-market.mjs`）**：
   - 加固人工接管后禁止持仓归零反推 `not-created`、未结清 `unknown` 有界收敛解除历史清理阻塞、事务后回调异常隔离与 `lastLease` 前移；
   - 统一 Aster/Gate/Bitget/Variational/Hyperliquid 写与撤单拒单白名单核验（`-2010`、HTTP 429、非 JSON 响应、夹带订单字段一律归 `uncertain`）、Variational `observedTerminal` 冲突拦截、OKX/Bitget 严格 IP 列表校检、Aster 单向持仓严判、多所单飞防惊群（`untilAborted`）、`LighterBook.rawSourceTime` 与低延迟 WS 半关闭安全收口及 0 字节连续续传帧上限防护（`MAX_EMPTY_CONTINUATIONS = 32`、`MAX_FRAG_FRAMES = 4096`）。
2. **CrossEx、双腿策略矩阵与除息套利（`src/crossex/`、`src/oil/`、`src/hynix/`、`src/goldoil/`、`src/native-spread/`、`src/exdiv-arb/`、`src/service/{oil,exdiv-arb,native-accounts-assembly}.ts`）**：
   - CrossEx 全链路加固非 legacy 组合平衡拦截、并发 `pause`/`preemptInFlight` 即时撤单与非 0ms 紧循环收尾、`notional` 平仓比例与 `makerLeg=B` 对冲腿全校验、自动调仓预览一致性/缺档位 fail-closed/120s 冲突交接防死锁、多合约 `truncatedTailBySymbol` 与 `accountLevFor` 空串回退；
   - 原油规则单写者租约 CAS、海力士动态 `okx-account.json` 跨所隔离、原生价差瞬时 L205 豁免与资金费判空、除息三路径绝对步长 `<= step/2` 查无容差、HL 缺 `cloid` 成交/活动挂单核验、并发写事务重验与减险平仓 L205 豁免。
3. **Apyx 链上金库/循环贷、MEV、Chain-Arb 与平台安全/部署（`src/apyx/`、`src/mev/`、`src/chain-arb/`、`src/security/`、`src/service/`、`src/runtime.ts`、`src/any-signal.mjs`、`deploy/`）**：
   - Apyx 补齐共享 STRC `rejectUncreatedHedge` 防并发覆盖 `remoteId`、CoW 阻断防穿透 Kyber、Vault 同 nonce 逐单撤单并集 RBF（含子集提 Gas 与 `allowAdvanceFallback` 精准收窄）、Kyber `rem=1n` 缺证据有界补扫闭环、停机态 4 处 Kyber 回滚/替换/回执统一保持 `canceling` 并清 `cancelRequestedAt=null`、多 RPC 批内部分错误故障转移与多源共识自愈；
   - 修复全局急停漏读 `kyber.activeOrders` 与未中止活动 DEX 测速、补齐 16 条写路由 Step-Up 2FA 保护与重置恢复码吊销旧令牌、只读令牌脱敏远端 MEV Worker `urlHost`/`workerId`、L205 损坏原油规则通配保护；
   - 修复停服超时有界宽限保 `onStopped` 与 `store.close()`、P0 备用 Webhook fail-closed、无超时链式 `anySignal` GC 泄漏、导入助手符号链接/同秒重启防护、MEV 反跑异常处理与本机死手开关误停、Chain-Arb 单调时钟/限流与充币只读连接探测全链路接线，以及 `deploy/{backup,restore,install,install-watch,install-mev-worker}.sh` 与 `main_watch.py` 安全边界加固。
4. **VarLighter/DEX 实盘、数据链路与性能长稳（`src/varlighter/`、`src/dex/`、`src/monitor/`、`src/market/`、`src/funding-arb/`、`src/fundingbook/`、`src/funding-ranking/`、`src/var-screener/`、`src/token-regime/`、`src/cap-yt/`、`src/asset/`、`src/replay/`、`tools/mcp/`）**：
   - VarLighter/DEX 闭环 `l2NetExec` 并发锁、`recoverFromAccount` 兄弟切片隔离、HTTP 5xx/408/499 分类、停服先排空测速 ALO 撤单、空侧/倒挂 `revokeTop()`、`l2_band` 平衡点无偏归一化、6 处 `growthMode !== 'enabled'` fail-closed、`guardianIntervalSec` 收紧至 `[10, 150]`（兼容旧值钳位）及做市 M2 实盘前风控门禁；
   - 修复永续分片断连失活（`isBookLive` + `invalidate.markTimes` 防迟到帧复活 `deadMarks` + `monitor-data` `patchMode` 同步清缓存）、`fundingbook` HL 计价白名单、`funding_ranking` 全量 `topAbsApr`、`token-regime` 陈旧核验，并落实 6 项全平台性能优化。
5. **前端全栈修复与 6 项交易员 UX 升级（`web/**`）**：
   - 静态打包 `KillSwitchDialog` + `StepUpModal` 与 `ApyxDeployMemoryBackup` / `ApyxOfflineEmergencyFallback` 确保断网/401 零崩溃秒开与冷钱包应急可达；全站写路径统一处理 `StepUpCancelledError` / `StepUpUnavailableError` 与 401/403 前置释放防自锁；补齐 CrossEx 全量 409/503 拒因文案、空仓紧凑首屏与草稿保留、自动调仓 L091 折叠区外漂移提示与弹窗告警、VarLighter 停机 `sessionId` / `expectedHaltSeq` 契约、大页懒拆包、`Ctrl+K`/`/` 速搜面板、移动端防误触底栏、总览异常置顶与统一回执栏，清零 Vite `node:*` 构建警告。

## 2. 多轮隔离独立 R3 审查与收敛记录

| 阶段 / 范围 | 独立审查员 | 结论与缺陷计数 | 处置状态 |
| --- | --- | --- | --- |
| 初审全仓 5 大域（基线 `93ebcf2b`） | 5 路只读审计员 | 发现 **24 P0 / 98 P1 / ~134 P2** + 6 性能瓶颈 + 6 UX 升级 | 分两波合入至 `R1_SHA` (`e3932cf4`)，除 2 项已登记留白外全部闭环 |
| 独立 R3 复审 #1（`93ebcf2b..e3932cf4`） | 4 路隔离复审员（后端×3 + 前端×1） | 检出 **2 P0 / 20 P1 / 19 P2 / 3 P3** | 3 路并行修复合入至 `FIX1_SHA` (`b44b2030`) |
| 增量复审 #2（`e3932cf4..b44b2030`） | 2 路隔离增量复审员（后端 + 前端） | 收敛至 **0 P0 / 2 P1 / 2 P2 / 0 P3** | 定点修复提交至 `FIX2_SHA` (`578e1568`) |
| 终轮增量复审 #3（`b44b2030..578e1568`） | 全新只读终轮复审员 | **PASS：P0 = 0 / P1 = 0 / P2 = 0 / P3 = 0** | 全部根因闭环，零断言放宽 |
| 变基对齐复核（`9af404e2..121e4796`，9 交集文件） | 只读变基核验员 | **PASS：9/9 完整保留，P0 = 0 / P1 = 0 / P2 = 0** | 主线 `v0.331.0–v0.333.0` 与本次审计修复零遗漏共存 |
| Linux CI 修复增量复核（`c2037c5b..88ca6bd0`，11 文件） | 只读增量复审员（`rereview-ci-fix`，board `#124`） | **PASS：P0 = 0 / P1 = 0 / P2 = 1** | 无安全削弱或阻塞缺陷，1 项防御性 P2 已正式登记 |

### 已登记留白（P2，3 项）

| 编号 | 位置 | 摘要与登记理由 |
| --- | --- | --- |
| `#49 P2-13` | `contracts/MevExecutor.sol:293-312` | `_running = false` 位于 `block.coinbase.call` 与 `_send(start, owner, remain)` 之前；受 `onlyOwner`/`onlyOperator` 约束，且为保持已部署合约编译字节码哈希零变更，本次不触碰链上合约源码，登记留待下次合约升级窗口调整 |
| `#49 P2-44`（后半） | `src/apyx/exec-store.ts`（`clearKyberDust`） | 仅保留内部账本接口，未在缺乏完整 Step-Up 2FA 权限分级与前端二次确认交互前擅自暴露新的 HTTP 清理写路由，登记留待后续独立评估 |
| `#124 P2` | `src/token-regime/feed.ts:1103` | `buildStateView()` 过期检查循环中 `store.getOnchainCursor` 缺少防御性 `try/catch` 兜底，不影响功能正确性与已验行为，登记为后续稳健性优化项 |

### 待核实清单（6 项，均已采取保守防御且不盲猜修改）

1. **Lighter 实盘撤单部分成交回执 `remaining_base_amount` 精确形态**（`#43 待核实-1`）：待实盘部分成交撤单样本核实。
2. **Binance Portfolio Margin `/papi/v1/um/algo/openAlgoOrders` 与 `dual` 路径实盘响应**（`#43 待核实-2`）：待组合保证金实盘样本核实。
3. **Hyperliquid 线上 `userFillsByTime` 超过 2,000 条时的真实排序方向（升序/降序）**（`#48 待核实`）：`src/varlighter/accounts.ts` 已实施保守时间窗二分切分（`MAX_ENTROPY_REQUESTS = 11`），无论升序/降序均防漏记与死循环，仍保留线上排序语义待核实。
4. **Kyber 0.10% Maker 协议费扣收方向（内扣/外加）**（`#49 待核实-1`）：依赖私有合约仓 `CowSignerVault.sol` / `DSLOProtocol`，保持现口径待核实。
5. **Apyx 循环贷 `maxDebtIncreasePerTx` 2 wei 舍入预留**（`#49 待核实-2`）：依赖私有合约仓 `MorphoLoopVault.sol`，保持现口径待核实。
6. **特权助手 Node `spawnSync({ uid, gid })` 附加组残留**（`#49 待核实-3`）：`import-*`/`workbench-source` 交互式 `sudo` 场景下需在 Ubuntu 24.04 + Node 24.15 实测 `/proc/self/status` `Groups:`，后续建议统一改 `setpriv --clear-groups`。

## 3. 性能与前端分包量化对比

### 3.1 后端性能与长稳优化（离线可复现压测，Node v24.22.1）

| 维度 / 指标 | 优化前基线 | 优化后 | 改善幅度 |
| --- | --- | --- | --- |
| `funding-arb` 事件循环延迟（5,200 报价 / 25,400 配对，p95 / p99 / max） | `204.08 / 210.24 / 222.17 ms` | **`19.14 / 20.12 / 20.12 ms`** | **-90.4% ~ -90.9%（~10.7×）** |
| `funding-arb` `stateView` 单次重建均值 / 混合 30 请求均值 | `82.80 ms` / `66.23 ms` | **`16.55 ms`** / **`5.52 ms`** | **-80.0%（5.0×）** / **-91.7%（12.0×）** |
| `var-screener` 1,200 标的 100 次未变更 GET（目录重建 / 外所重扫 / 均值） | `100 次 / 101 次 / 5.95 ms` | **`1 次 / 1 次 / 0.18 ms`** | 重建/重扫 **-99.0%**，耗时 **-97.0%（33×）** |
| `ReadViewCache` 未变更 204 命中率（`funding-arb` / `token-regime` / `cap-yt`） | `0% / 0% / 0%` | **`100% / 100% / 100%`** | **+100pp**，耗时降 **75.4%–98.4%** |
| `asset.sqlite` 20 个无变更轮询周期写盘次数 / `dailyChanges` 缓存命中率 | `20 / 20` 写盘，命中 `0%` | **`0 / 20` 写盘**，命中 **`100%`** | 写盘 **-100%**，读耗时 **-69.5%** |
| `fundingbook` / `options-iv` / `var-screener` 清理与 WAL 截断 | `SCAN` / WAL `1.87–6.09 MiB` | **`SEARCH USING INDEX`** / WAL **`0 B`** | 日清理 **-48.7% ~ -77.6%**，WAL **-100%** |
| `replay/recorder` `flush()` 同步主线程阻塞（36,000 事件，6.05 MiB） | `27.30 ms` | **`0.165 ms`** | **-99.4%（165×）** |
| `settlement-collector` 3 槽满载 200 次 1Hz 扫描（3,000 合约） | `171.65 ms` | **`0.050 ms`** | **-99.97%（3,433×）** |

### 3.2 前端分包与首屏预算（生产构建 `web/dist`，`121e4796` 实测）

| 指标 / Chunk | 改造前基线 | 改造后（变基终态 `121e4796`） | 说明 |
| --- | --- | --- | --- |
| `CrossExPage-*.js`（主入口） | `247.44 kB` (gzip `80.16 kB`) | **`61.07 kB`** (gzip **`20.41 kB`**) | **-75.3%**；懒拆 7 个子面板 |
| `ApyxPage-*.js`（主入口） | `211.80 kB` (gzip `51.16 kB`) | **`68.90 kB`** (gzip **`17.47 kB`**) | **-67.5%**；懒拆 4 个页签并静态保留离线应急恢复入口 |
| 首屏冷启动总包体（`loading.test.mjs` 实测） | — | decoded **`456,417 B`** (≤ 600 KB) / gzip **`135,496 B`** (≤ 170 KB) | 含静态 `KillSwitchDialog` + `StepUpModal` + `CommandPalette`，FCP `576 ms` |
| Vite `node:*` 构建警告 | `2` 条 | **`0` 条** | 清零（`built in 561ms`） |

## 4. 验证证据与未运行项

- **Windows 原生检查（`121e4796`）**：
  - `pnpm check`：通过（exit 0）
  - `pnpm lint:ts`：通过（exit 0，生产 1204 / 测试 523 文件，0 违规；`as unknown as 15/15`，遗留 `any 1/1`）
  - `pnpm build:web`：通过（exit 0，`2385 modules transformed`，`built in 561ms`）
  - `D:\Git\bin\bash.exe -n deploy/install-mev-worker.sh`：通过（exit 0）
  - 跨模块后端与前端单测（分批覆及全量修改套件，变基后 62 文件 `web/test/*.test.mjs` + `crossex-refusal-contract` + `web-css` + `options*.test.ts` + `architecture`：**677 pass / 0 fail / 6 skipped**）
  - 生产构建真实 Chrome 浏览器验收（**1280×800 / 390×844**，0 console error / 0 pageerror / 0 CSP 违规 / 0 横向溢出）：变基后 7 套浏览器套件（`loading`、`crossex`、`options-taker`、`overview`、`security-audit`、`apyx-vault-binding`、`varlighter-maker`）**42/42 全绿通过**。
- **Linux CI `install_full=true` 全链路预验闭环**：
  - **预验 Run #1（`50546538224`，分支 `codex/preflight-c2037c5b`）**：捕获 6 个作业失败对应 7 项 Linux/全量专项问题——`deploy/install.sh` `--set-password` 暂存软链 `.password-check.<id>/config.json` 触发 `readPrivateFile` `O_NOFOLLOW` `ELOOP`、`token-regime-onchain` 链上覆盖过期边界与 `store.revision()` 缓存失效、`funding-arb-backfill` 稳态复用快照导致 `capturedAt` 老化超 90s 误标 `'stale'`、`install-keep-installed` `runPageGuard` 缺失 6 平台目录变量、`dex-livekeys` Linux 父路径非目录 `ENOTDIR` 契约漂移、`dex-service` Unix Socket 停服新请求未及时挂载拒绝处理及只读诱饵 `-wal`/`-shm` 清理时序——全部已按根因修复于 **`88ca6bd0540587ae67a5825ae8a96672e2c759d5`**（本地受影响套件 265 pass / 0 fail / 6 Linux skip，独立增量复核 `#124` PASS）。
  - **预验 Run #2（`50548425702`，分支 `codex/preflight-88ca6bd0`，`https://github.com/hxx344/trading-platform/actions/runs/50548425702`）**：Attempt 1，耗时 4m58s，`conclusion=success`，**26/26 活跃 job 全绿**（`check`、`lint`、`platform-plan`、`install (all)`、`watch (fresh/upgrade)`、`signal-runtime (24.15.0 & 24.22.1)`、`web-browser (1/2/3)`、`test (1-6)` 及全部 9/9 `platform-systemd` 真实 Ubuntu 24.04 systemd 场景，`durations` 按非主线预验预期跳过，0 失败）。
- **未运行项**：真实主网 RPC / Builder / 交易所实盘下单与 `probes/`（按交易安全红线全程使用离线替身与隔离 SQLite 验收）。
