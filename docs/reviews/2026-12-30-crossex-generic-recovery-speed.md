# CrossEx 通用双腿挂单降频与自动恢复提速

2026-12-30，R3。覆盖[通用双腿挂单降频与自动恢复提速](../crossex.md#通用双腿挂单降频与自动恢复提速2026-12-30r3回滚版本-v04141)（涵盖 `1000PEPE / PEPE` 等非 legacy KORU 普通 Maker + IOC 组合）。Gate 主挂专用 KORU 执行器（`rpi.ts`/`execution.ts`）、前端页面、账本表结构、HTTP 接口、除息、ADL、调仓策略及原有恢复硬上限均保持不变。回滚目标为已核实完整正式附件的 [v0.414.1](https://github.com/hxx344/trading-platform/releases/tag/v0.414.1)（`eb549886`）：回滚前暂停 CrossEx 任务，按原号核清在途委托、两腿实仓与残腿归属，备份账本后可直接回退，无需数据迁移。

## 范围与三轮独立审查

- **提交范围**：功能基线 `eb549886..19bd32ce`，首轮修复 `19bd32ce..b1846ce5`（`FIX1`），二轮修复 `b1846ce5..85286fb3`（`FIX2`）。
- **改动文件**：`src/crossex/{auto-resume,client,generic-exec,maker-market,private-stream,service}.ts`、`test/crossex-generic-recovery-speed.test.ts`、`docs/crossex.md`、`docs/module-index.md` 与本记录。
- **审查过程**：三轮审查均使用独立只读子代理隔离作者上下文（首轮深度全检 `eb549886..19bd32ce`，第二轮增量复审 `19bd32ce..b1846ce5`，第三轮增量复审 `b1846ce5..85286fb3`）。首轮检出 2 个 P1、4 个 P2（无 P0）；`FIX1` 闭环全部 6 项，但第二轮增量复审检出 `FIX1` 在 `refreshProtection` 引入 1 个新 P1 及 1 个非 Hyperliquid 跨币种平仓 P2；`FIX2` 修复后第三轮增量复审确认 **P0: 0、P1: 0、P2: 0、P3: 0**，达到 R3 合入与正式发布门槛。

| 轮次与级别 | 问题摘要、处理与核验依据 |
| --- | --- |
| 首轮 P1-1 | `service.ts` 的 `needsRecovery()` 误用 `needsGenericPendingRecovery()`，导致通用 `review + pending + autoResume` 在 SIGTERM 且有在途 HTTP 命令时跳过等待 `commandDone`。改为 `hasGenericPendingForDrain()`，并由 `test/crossex-generic-recovery-speed.test.ts` 对照 3 实测在途 `reconcile` 失败后由 drain 接管清零。 |
| 首轮 P1-2 | `isHarmlessGenericAssetPush` 的 `USDT` 分支漏耗 `primaryAssetLimits`、缺 `equity` 时跳过 `futures_initial_margin`/`futures_maintenance_margin` 校验，且组合 `debitOffset` 依赖 `peerPositionsBySymbol` 未覆盖无持仓预留与多币池化账户。现于 `client.ts` `makerBases` 保存 `rawAvailable` 与 `genericSingleUsdt`，对齐 `inspectPrimaryPush` 全字段校验、无条件校保证金与 `mm <= im`、`upnl` 缺 `equity` fail-closed，并以 9 项负向用例覆盖。 |
| 首轮 P2-1 | 非 legacy 组合 `GET /accounts` 返回 `[USDT, GT(0)]` 时 `singleUsdt` 因 `!budget` 恒为 `false`，导致零余额附属币过滤静默失效。现于 `inspectAccountAssets` 独立计算严格 `genericSingleUsdt`（保持旧 `singleUsdt`/`assetIssue` 契约不变），并在 `[USDT, GT(0)]` 正向用例与 `test/crossex-client.test.ts` 回归通过。 |
| 首轮 P2-2 | `refreshCancelBy` 与 `checkProtection` / `refreshProtection` 加固：`checkProtection` 改用全字段 `sameSpec`；`completeOpenOrderList` 前置于 `openOrders.length === 0`；`sameOwn` 补 `cleanMakerReport`；补 `requiredMargin` 增长拦截、`checkL205BeforeOpen(plan, null, false)` 与 `validUntil` 24 小时封顶，同步修正 `docs/crossex.md` 对并发部分读账失败保守撤单的说明。 |
| 首轮 P2-3 | `prePushes` 缓冲在批次提前退出未 flush 时漏增 `link.version`，现加 `preFlushed` 在 `detach` 补增；补齐 `>64` 溢出与 `pricing.errors` 提前退出测试。 |
| 首轮 P2-4 | 补齐上述全部失败路径用例、立即撤单 (`<5s`) 与 6s 兜底 (`6~7.5s`) 分离断言，及 `reconcileGenericAccount` 冲突压制唤醒与抛错 `finally` 解绑测试。 |
| 二轮 P1 | `FIX1` 在 `refreshProtection` 直接对 `protectionPair()` 返回的 `at: 0, markAt: 0` 调 `isBookCurrent`，在真实 `createMarket()` 的 `createSpecHistory().current()` 下会恒返回 `false` 导致 4 秒误撤。现对齐 `quote()` 注入 live WS 的 `depth.at`/`mark.markAt`，并在 `generic-exec.ts` 跟踪 `currentMarket` 防止跨 30 秒 `bookSpec` 窗口误撤；测试替身升级为真实 `createSpecHistory()` + `at: 0, markAt: 0` 覆盖 16s 成交、45s 封顶与撤销立即撤单。 |
| 二轮 P2 | 非 Hyperliquid 跨币种 `qty` 平仓（如 `GATE USDT + OKX USDC`）同样依赖计价币汇率夹紧限价。现将 `isHarmlessGenericCloseAssetPush` 补齐 `uid`/`user_id` 校验并扩展至所有异计价币组合，新增 `GATE_FUTURE_BTC_USDT + OKX_FUTURE_BTC_USDC` 平仓测试。 |

## 同机隔离对照基准

Windows 原生 Node `v24.22.1`，以 `eb549886`（`v0.414.1` 临时分离工作树）对照最终提交 `85286fb3`（`after-fix2`），同机隔离账本与虚拟/模拟 RTT 时钟对比：

| 场景 | 基线 `v0.414.1` | 优化后 `85286fb3` | 变化说明 |
| --- | ---: | ---: | --- |
| 通用无残腿 `paused` 首轮自动恢复调度等待（N=20） | P50/P95 `2000ms` | P50/P95 `0ms` | 消除首轮 2000ms 本地空等（>1000×） |
| 截图待核恢复（含模拟 RTT：查/撤 30ms、账户 45ms、行情 35ms、重连 WS 250ms，N=15） | P50/P95 `425ms`（WS 关闭 1 次） | P50/P95 `175ms`（WS 关闭 0 次） | 端到端 `-58.8%`，保留健康 WS 与同轮单次核账 |
| `reconcileGenericAccount` 滞后查单 + WS 终态唤醒（N=25） | 固定轮询 `250ms` | 虚拟 `0ms` / 实际唤醒 P50 `0.108ms` | 本地等待提速约 `2,315×`（仍须完成 1 次 REST 原号核清） |
| 30 秒平静盘口（40.33% 持仓 + 1Hz 常规 `position`/`GT=0`/`USDT` 推送） | 误撤 `20` 次、误停/重入 `4` 次、挂单 `20` 次 | 误撤 `0` 次、误停/重入 `0` 次、挂单 `1` 次 | 消除常规推送与 6 秒固定到期引发的高频撤挂循环 |

**诚实边界**：上述百倍以上提速仅针对可消除的本地调度等待、轮询空等与无谓 WS 重建；交易所 REST 查单、撤单、核账和跨所网络往返 RTT 属于不可压缩的外部耗时，每次结清仍严格以 REST 原号终态为准。

## 检查与未覆盖项

- **静态与构建**（均在 `85286fb3` 通过）：`node scripts/check.mjs`（5/5 契约与架构基线 + `tsc` 0 错误）、`node scripts/lint-ts.mjs`（0 违规，`as unknown as` 12/15，遗留 `any` 1/1）、`git diff --check`、`pnpm build:web`。
- **受影响测试**：`FIX1`（`b1846ce5`）跑通 18 组 CrossEx 测试（`crossex-generic-recovery-speed`、`crossex-auto-resume`、`crossex-auto-conflict`、`crossex-ws-reconnect`、`crossex-ws-cancel`、`crossex-client`、`crossex-ws-adl`、`crossex-ws-portfolio`、`crossex-ws-margin`、`crossex-multi-pair`、`crossex-hyperliquid`、`crossex-lighter`、`crossex-open-auto-recovery`、`crossex-r3-hardening`、`audit-exec-crossex-defects`、`crossex-portfolio`、`crossex-portfolio-account`、`loss-breaker-gate-crossex`）；`FIX2`（`85286fb3`）针对改动的 `maker-market`/`generic-exec` 重跑 7 组直接关联测试（`crossex-generic-recovery-speed`、`crossex-ws-capacity`、`crossex-book-r3-audit`、`crossex-hyperliquid`、`crossex-lighter`、`crossex-multi-pair`、`crossex-portfolio-adl`）全绿。
- **未运行项**：本机 Windows 不覆盖 Linux POSIX/systemd 行为，全量 `pnpm test` 与 Linux 专项验证交由正式发布主线 CI 与签名发布工作流核验；未改动前端交互，未跑浏览器验收；未连接真实交易所、真实账户或部署服务器。
