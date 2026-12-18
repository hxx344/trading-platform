# CrossEx 普通 Maker / RPI 批内 WS 快速撤单重挂追价

2026-12-18，R3。回滚版本为 **`v0.323.0`**（基线 `cf78fd9f`，无 SQLite DDL 与配置迁移）。回滚前须停止所有运行中、暂停或待核对的普通 Maker 与 RPI 任务，核清全部 `job.pending` / `job.ioc`、Gate 活单与双腿实仓/残腿，保留原账本、连接文件与未决保护标记。旧版本不可用于绕开冲突或继续当批自动发单。

## 范围与审查

- **提交区间与文件**：
  - 审查期原提交：首审基线 `c1cd32e4..b3a27010`（`R1_SHA`），增量修复 `b3a27010..54bcbc41`（`FIX1_SHA`）。
  - 对齐 `origin/main`（`cf78fd9f`，`v0.323.0`）后对应提交：`cf78fd9f..aa75f93b`（主功能实现）与 `aa75f93b..6f3be692`（首审缺陷修复），外加本留痕文档提交。
  - 涉及文件：`src/crossex/{types,maker-market,pricing,maker-state,rpi,execution}.ts`、`web/src/crossex/{CrossExPage.tsx,use-crossex.ts}`、`test/crossex-{pricing,rpi,ws}.test.ts`、`docs/crossex.md`、`docs/module-index.md` 及本审查记录。
- **方案边界**：采用批内常驻私有/公共 WS 驱动的快速撤单重挂（不引入 REST `PUT /crossex/orders/{order_id}` 原地改价），保持每张子单不可变 `(text, price, qty)` 与独立批次 UUID、严守 WS-5 REST 终态确认、保持 `history.ts` 1:N 批次配对规则。未改 SQLite 表结构、`Plan` 契约与 `cmd.hash`、HTTP 路由与鉴权/Step-Up、双 FOK、OKX 限价 IOC / Binance 市价对冲既有口径、`resume-hedge`、`balance`、`resolve-conflict`、`handoff-conflict`、杠杆调整、只读投影与脱敏字段、依赖或工作流。
- **两轮独立只读审查**：
  1. **首轮高深度 R3 审查**（独立只读子代理，隔离作者上下文，审查 `c1cd32e4..b3a27010` 并对照 `LESSONS.md` 相关条目）：发现 **1 P0、3 P1、2 P2、0 P3**。
  2. **第二轮轻量增量复审**（新开独立只读子代理，仅看 `b3a27010..54bcbc41`、6 条闭环清单、共享契约直接调用方与失败路径测试）：逐项核验代码与失败路径断言均真实有效，确认无需升级深审，结论 **0 P0、0 P1、0 P2、0 P3**，放行合入。

## 发现与处置

| 级别与编号 | 触发与风险 | 修复与失败路径验证 |
| --- | --- | --- |
| P0 | 发单后 0–2 秒 REST 刷新前（`!wsAcc && !baseHasOpenOrder`），`trackingAccount()` 返回未冻结挂单 IM 的 `base.available`，而 `evaluateMaker()` 只扣除 `extra = max(0, need - orderIM)`，虚增一笔 Gate `orderIM`，可能跳过 mark 跳涨时的 0ms 风控撤单或紧保证金下误追价后暂停 | `pricing.ts` 导出 `makerOrderIM` / `makerFilledGateCost`；`maker-state.ts` 在 `limits` 记录 `{ value, rev }`、`beginOrder` 捕获 `orderStartRevision`（不增 `revision`），`trackingAccount` 在 `!baseHasOpenOrder && !closing` 时扣除未成交挂单 IM、已成交 Gate 占用、OKX 已成交空腿占用与 `debits`，并对 `entry.rev < orderStartRevision` 的发单前资产样本扣减、发单后样本直接取 `D.min`，既不虚增也不双扣。覆以 `test/crossex-ws.test.ts`（`tight margin 0-2s` 双路径：空腿 mark 跳涨 0ms 撤单暂停 & 紧保证金有利追价降级 `hold`） |
| P1-1 | `sleepBatch(ms)` 与 `waitBookEvent(ms)` 共用 `wakeBatchWait`，高频公私 WS 推送提前唤醒 `sleepBatch`，架空 250ms 最小重挂间隔、10s ≤ 20 窗口限流及 Post-Only 退避；循环依赖 `now() < target` 亦惧时钟回拨/冻结时钟 | `rpi.ts` 拆分为 `wakeStopWait`（仅 `batchLost`、`rt.stopMaker`、`!fast.streamHealthy` 触发）与 `wakeBookWait`；`sleepBatch` 改为单次 `setTimeout(done, ms)` + `wakeStopWait`。覆以 `test/crossex-ws.test.ts`（每 15ms 注入双腿盘口与资产推送，断言重挂间隔 ≥ 220ms） |
| P1-2 | `evaluateLiveMarket()` 在 `needsProtection(plan)` 为真时跳过 0ms `spread-or-depth` 撤单；`classifyHedgeErrors()` 先判 `'深度'`，并发保证金/杠杆/容量等硬风控错误会被掩盖为 `'spread-or-depth'` | `pricing.ts` 收紧 `classifyHedgeErrors`，任何非深度、非过期错误一律优先归类为 `'risk'`，并在 `evaluateMaker` 开仓入口前置 `account.openBlocked`；`rpi.ts` 移除 `needsProtection` 下的 0ms 撤单跳过，改在 `hedge()` 内仅当 `marketHedge && ready && needsProtection(plan)` 且现有 `ready` 无法覆盖 `delta` 或 `checkMarketHedge` 失败时刷新一次保护信息。覆以 `test/crossex-pricing.test.ts`（Binance/OKX 并发深度与硬风控优先归类 `risk`）与 `test/crossex-ws.test.ts`（`needsProtection` 为真仍 < 80ms 撤单、既有 `dynamic maxMarket shrink depth=8` 回归通过） |
| P1-3 | `waitForRequote` 15 秒等待循环在单腿 WS 高频推送而另一腿需 REST 回退时无 REST 限流，且私有流禁用（`streamDisabled === true` 但不断线）时不提前退出 | `maker-state.ts` 暴露 `streamHealthy`（`link.ws.alive && !streamDisabled`）；`rpi.ts` 在续挂入口、`sleepBatch` 与 `waitForRequote` 检查 `!fast?.streamHealthy` 立即暂停，且在 `link` 活跃时对 `waitForRequote` 内账户与行情 REST 回退均限流 ≥ 500ms（双腿 WS 新鲜仍 0ms 即时评估）。覆以 `test/crossex-ws.test.ts`（单腿高频洪泛期间 REST ≤ 5 次 & 非 USDT 资产帧触发 `streamDisabled` 后 < 1000ms 暂停） |
| P2-1 | `nextGuard` 先调 `requireOwned` 再检查 `now() >= readyPricing.expiresAt`，纯账户快照满 6000ms 过期会被 `requireCurrent` 误判为 `conflict` 进入 `review` | `rpi.ts` 在 `nextGuard` 中将 `currentAccount.at > t`（`pause`）与 `t >= readyPricing.expiresAt || t - currentAccount.at >= 6000`（`reprice`）前置到 `requireOwned` 之前。覆以 `test/crossex-ws.test.ts`（子单 #2 临发快照过期 6500ms 安全重报价并成交，不进 `review`） |
| P2-2 | `origin/main` 已前进至 `v0.323.0`；需补齐 OKX IOC 空腿与 `action: 'close'` 批内 WS 追价测试 | 补充 `test/crossex-ws.test.ts`（OKX 限价 IOC 部分成交后有利追价补齐 & 平仓方向不利 0ms 撤单与部分成交后追价归零）；增量复审通过后已无冲突 rebase 到 `cf78fd9f`（`v0.323.0`）并回填回滚基准 |

## 验收与本地延迟实测

环境：Windows 原生 Node v24.22.1、pnpm 11.25.0（未启用 WSL）。

### 1. Rebase 后最终代码（`6f3be692`）实跑检查

- `pnpm check`：通过（含文档与类型检查）
- `pnpm lint:ts`：通过（生产文件 1217 个、测试文件 524 个，0 违规）
- `pnpm build:web`：通过（956 ms）
- `node --test --test-reporter=dot test/crossex-pricing.test.ts test/crossex-books.test.ts test/crossex-client.test.ts test/crossex-history.test.ts test/crossex-setup.test.ts web/test/crossex-form.test.mjs`：全部通过
- `node --test --test-reporter=dot test/crossex-rpi.test.ts`：全部通过
- `node --test --test-reporter=dot test/crossex-execution.test.ts`：全部通过
- `node --test --test-reporter=dot test/crossex-ws.test.ts`：134/134 通过（1m14s）
- `node --test --test-reporter=dot web/browser/crossex.test.mjs`：12/12 通过（51s，覆盖 1280 桌面与 390 手机双视口）

### 2. 离线延迟基准（`$env:CROSSEX_WS_BENCH='1'`）

在修复提交 `54bcbc41`（rebase 后为等价代码 `6f3be692`，主线推进未触及 `src/crossex`）执行 `node --test --test-name-pattern="latency|benchmark" test/crossex-ws.test.ts`，使用生产调度、签名客户端、WS 解析、执行风控与临时 SQLite（FULL 同步），交易所网络与本机 UID 锁由替身模拟（单位：ms）：

| 场景 | 样本 | P50 | P95 | 最大 |
| --- | ---: | ---: | ---: | ---: |
| 批内追价：不利盘口推送 → 发起 WS 撤单（Maker/RPI 各半） | 8 | 0.96 | 2.37 | — |
| 批内追价：撤单确认 → 发起下张 WS 挂单（Maker/RPI 各半） | 8 | 12.40 | 15.89 | — |
| Gate 成交 → Binance 市价对冲（完整就绪 `lag=0`） | 240 | 17.11 | 25.66 | 48.40 |
| Gate 成交 → Binance 市价对冲（仓位/资产迟 20 ms） | 80 | 16.75 | 18.49 | 25.06 |
| Gate 成交 → Binance 市价对冲（仓位/资产迟 40 ms） | 80 | 16.45 | 27.59 | 32.36 |
| 慢路回退（仅逐笔、缺仓位且公共盘口断开 `lag=-1`） | 8 | 201.34 | 214.25 | 214.25 |
| 周期跟踪读账户同步收到成交（`lag=-2`） | 8 | 16.88 | 20.13 | 20.13 |

### 3. 未验证项与边界说明

- **未实盘验证**：未使用真实 CrossEx 专户凭据，未接入线上 Gate/Binance/OKX 实盘撮合、公网往返延迟、真实 Post-Only 拒单频率与多资产复杂保证金场景；离线基准不代表实盘延时上限。
- **Linux 全量回归**：Windows 本地未运行 POSIX / Linux 专项测试与全仓 `pnpm test`，交由正式发布 SHA 的 GitHub Actions 主线 CI（`ci.yml`）与签名发布工作流（`release.yml`）把关。
- **服务器部署**：按规则仅完成 GitHub 正式发版，未部署或改动线上服务器。
