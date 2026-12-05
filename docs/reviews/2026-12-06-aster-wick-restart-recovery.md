# R3 审查记录：`aster-wick` 服务更新与重启自动恢复

- **日期**：2026-12-06
- **目标版本**：`v0.189.0`（回滚基线 `v0.188.0`）
- **风险等级**：**R3（高风险）** — 涉及 Aster / Binance 实盘与影子观测冷启动自动恢复边界、独立状态库 `aster-wick.sqlite` 增量建表（保持 `PRAGMA user_version = 1` 兼容回滚）、跨账户身份隔离与 L207 凭据吊销。
- **涉及范围**：
  - 修改：`src/aster-wick/{types,store,engine,quoter}.ts`、`src/service/{aster-wick,feishu-alerts}.ts`、`web/src/{AsterWickPage.tsx,AsterWickSetup.tsx,aster-wick-form.ts}`、`scripts/dev-aster-wick.ts`、`test/{aster-wick,aster-wick-setup}.test.ts`、`docs/aster-wick.md`
  - 明确未改：`src/aster-wick/http.ts`、`src/control/main.ts`、`executor-live.sqlite` 结构、`deploy/install.sh` 及全部 systemd 单元。

---

## 审查轮次与收口明细

| 轮次 | 独立审查子代理 | 发现统计 | 核心关闭项 |
| --- | --- | --- | --- |
| Round 1 | `6c8511b3-f24e-409a-86da-ef1e1f4cbd1c` | 3 P0 / 3 P1 / 3 P2 / 1 P3 | **P0-1** `reconcileVenueOpenOrders` 与 Step 3 计入全部未确认终态挂单，Priority 1 合并 `unresolvedLiveOrders > 0 \|\| activeLiveOrders.length > 0` 强制 `halted`；**P0-2** `pause()`/`stop()` 在异步 `cancelAll` 前同步落盘意图并优先检并发 `halted`；**P0-3** `stepOnce()` 冷却到期增加 `lifecycleActive === 0 && !this.stopping` 与 `lifecycleGeneration++`，`start(shadow)` 末段复核实盘态，且 `quoter.ts:cancelSlotInner` 按 `order.mode` 决定是否发交易所撤单；**P1-1** Priority 1 保留冷启动熔断原因，Priority 7/9 预检后复核晚到异常；**P1-2** 冷却到期切回运行无条件 `feed.setSymbols(...)` 同步完整选币池；**P1-3** L207 凭据校验覆盖冷启动前段与预检每次退避重试；**P2-1~3 / P3-1** `setup()` 新代次传 `allowAutoResume: false` 兜底、前端连亏冷却期放开「取消自动恢复」按钮、补齐 7 类回归单测与展示一致性。 |
| Round 2 | `2f552cac-b1a6-499a-a492-b2f8ae9a7d9b` | 0 P0 / 1 P1 / 2 P2 / 3 P3 | **P1-1-R2** 冷启动 `coldStartPhase` + `coldStartWsFills` 捕获 WS 晚到成交，Priority 1 与 `interceptLateColdStartAnomaly` 纳入未结/在途对冲与 `hedging` 仓位，并以全字段 `livePositionFingerprint` 替代行数对比、全部停机分支显式置 `mode = 'live'`；**P2-1-R2** Step 3 二次查单 `-2013` 遇部分成交反证不标 `canceled`（L093）；**P2-2-R2** `pause()`/`stop()` 改判 `isHalted() \|\| haltReason !== null` 防止 `enterHalted()` 后紧接 `beginStop()` 误记 `accepted`；**P3-1~3** 对齐 `mode`、告警与 `recoveryNotice` 条件，并补齐 6a–6d 回归测试。 |
| Round 3 | `75f412a8-0b22-499b-8670-7127d27f1a7a` | **0 P0 / 0 P1 / 1 P2 / 0 P3** | **PASS（签核通过）** — Round 2 全部 P1/P2/P3 已闭环；新发现 1 处 Step 3 首次 `queryOrder === null` 分支对已见部分成交反证的对称遗漏（P2），已同批 2 行补齐（L093）。 |

---

## 验证记录与限制

- **静态检查与构建**：`pnpm check` 通过；`pnpm build:web` 通过。
- **本地单测**：`node --test --test-reporter=dot test/aster-wick.test.ts test/aster-wick-setup.test.ts` 全部通过（覆盖旧 v1 库平滑升级与 `user_version = 1` 回滚兼容、`shadow`/`running`/`paused`/`halted`/连亏冷却全重启矩阵、瞬时预检重试与硬拒绝不重试、中止保留意图、L207 前置与退避窗吊销、预检期同仓位合并加仓/在途对冲/熔断拦截、跨账户三元组隔离及 `setup`/`reset` 清理）。
- **浏览器验收**：本地替身预览 `node scripts/dev-aster-wick.ts --port 4749 --recovered` 完成 `1280×800` 与 `390×844` 双视口实测（「服务重启已自动恢复」横幅、点击「知道了」收起、「启动实盘」确认弹窗含重启自动恢复与拦截说明、零控制台与 CSP 报错、零页面级横向溢出）。
- **未运行与待实测**：真实服务器上执行页面「系统更新」重启执行服务后的真实 Aster/Binance 账户自动恢复与实网用户流衔接（本机以替身与单测覆盖，生产升级后观察验证）。
