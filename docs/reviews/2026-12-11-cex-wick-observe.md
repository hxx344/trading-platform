# 审查记录：`cex-wick` 免 API 观察模式（`observeOnly`）

- **日期**：2026-12-11
- **风险等级**：**R3（高风险）** — 涉及实盘/模拟执行门禁、无凭据冷启动与热升级（观察 ↔ 实盘）生命周期、未结清实盘账本 Fail-Closed 保护、独立 Worker 线程协议隔离及前端 `#/cex-wick` 交互改版。
- **回滚基线**：**`v0.260.1`**（`sudo bash install.sh --version v0.260.1`；未修改 SQLite 表结构，不写或覆盖 `wick_ledger_account` / `cex-wick-account.json`，可无损回滚）。
- **目标版本**：**`v0.261.0`**
- **审查范围与提交链**：
  - 主线基线（`origin/main`）：`156b1c5a`（`v0.260.1`；变基前起点 `17931224`）
  - 功能基线（`R1_SHA`）：`8924dcd4`（变基前 `b98f09b0`，`feat(cex-wick): 支持免 API 观察模式并保留实盘热接入与多层安全门禁`）
  - 首轮整改（`FIX1_SHA`）：`5f820ac5`（变基前 `5ac1c563`，`fix(cex-wick): 修复免 API 观察模式 R3 审查检出的全部 P1/P2/P3 缺陷`）
- **最终结论**：**通过（P0 = 0，P1 = 0，P2 = 0，P3 = 0）**

---

## 1. 首轮高深度独立 R3 审查（`17931224..b98f09b0`，只读 `inherit` 子代理 `d57a3d61`）

共检出 **0 P0 / 2 P1 / 5 P2 / 1 P3**，全部在 `FIX1_SHA` 中闭环修复：

| 编号 | 级别 | 问题描述 | 修复落地 | 闭环验证 |
| :--- | :--- | :--- | :--- | :--- |
| P1-1 | P1 | `src/cex-wick/account.ts` `unsettledWickReasons` 对 `attention` 仓位与 `inflight`/`unknown` 对冲未按 `mode = 'live'` 过滤，且 `engine.ts:851` 用未过滤模式的 `listAttentionPositions()` 拦观察启动，导致影子 `attention` 仓位重启后误判为未结清实盘并永久死锁 | `account.ts`（`unsettledWickVenues`/`unsettledWickReasons`/`unsettledWickSymbols`）统一按 `mode = 'live'` 过滤；`engine.ts:851` 改为 `listAttentionPositions().some(p => p.mode === 'live')` | `5f820ac5` + `test/cex-wick.test.ts` 影子 `attention`/`inflight` 重启与归档测试 + 复审通过 |
| P1-2 | P1 | `src/service/cex-wick.ts` `setup()` 在 `verifyDraftCredentials()` 后调用 `finalizeCexWickSetup`、`resolvePageIdentity`、`inspectUnsettledWickDb` 位于外层 `try...finally` 之外，抛错时 `mutating` 永久卡死在 `true` | 将 `verifyDraftCredentials`、`if (shut)` 及全部后续校验与切换逻辑统一纳入单个外层 `try...finally`，保证任何异常必复位 `mutating`/`pendingUses*` 并唤醒循环 | `5f820ac5` + `test/cex-wick-thread.test.ts` 错账重试成功测试 + 复审通过 |
| P2-1 | P2 | 观察模式运行模拟盘时（`canManage === false`），总览横幅仍提供「接入实盘账户」按钮且设置页 `defaultOpen` 未判断 `canManage` 强行展开表单并禁用收起按钮；浏览器 mock 写死 `canManage: true` | 总览在 `!canManage` 时隐藏按钮并提示先停模拟盘；`AccountCredentialsCard` 仅在 `!managed && canManage` 时自动展开且允许收起已打开表单；浏览器 mock 同步 `canManage = (status === 'stopped')` | `5f820ac5` + `web/browser/cex-wick.test.mjs` 1280/390 验收通过 + 复审通过 |
| P2-2 | P2 | `AccountCredentialsCard` 运行模式仅二态判断且未渲染 `setup.error`，凭据异常时误显「实盘就绪」 | 改为 `observeOnly` / `liveReady` / 异常待初始化三态文案，并在 `setup.error` 非空时展示错误提示条 | `5f820ac5` + 复审通过 |
| P2-3 | P2 | `openWickStore({ shadowOnly: true })` 未拦截 `saveRuntimeState` 写 `live`/`running` 与 `insertTelemetry` 写 `live`；`engine.stop()` 残余挂单分支无条件置 `mode = 'live'` | `store.ts` 对 `saveRuntimeState` 与 `insertTelemetry` 补齐 `409 live_credentials_required` 拦截；`engine.ts` `stop()` 改为 `this.mode = this.observeOnly ? 'shadow' : 'live'` | `5f820ac5` + `test/cex-wick.test.ts` 全 5 类存储门禁测试 + 复审通过 |
| P2-4 | P2 | `daily-report-wiring.ts` 空闲观察态静默跳过逻辑未检查 `todayStats.live.trades > 0` 与 `recoveryNotice.kind === 'blocked'` | 收紧静默条件为 `shadowTrades === 0 && liveTrades === 0 && recoveryKind !== 'blocked'` | `5f820ac5` + `test/daily-report-collector.test.ts` + 复审通过 |
| P2-5 | P2 | 缺少 `shadowOnly` 全量存储门禁、`setup()` 失败回滚重试、影子 `paused`/`halted`/`attention` 冷启动恢复及真实 `buildWickWorkerEngine({ observeOnly: true })` 测试 | 在 `test/cex-wick.test.ts`、`test/cex-wick-thread.test.ts`、`test/daily-report-collector.test.ts` 全部补齐 | `5f820ac5` + 复审通过 |
| P3-1 | P3 | 停机前为 `desiredMode === 'live' && desiredStatus === 'stopped'` 时冷启动仍生成误导性 `blocked` 拦截提示 | 保留重置持久化状态为 `stopped/shadow`，仅在 `saved.desiredStatus !== 'stopped'` 时设置 `recoveryNotice` | `5f820ac5` + `test/cex-wick.test.ts` + 复审通过 |

---

## 2. 第二轮独立增量复审（`b98f09b0..5ac1c563`，只读 `flash` 子代理 `03c06813`）

- **结论**：**通过（P0 = 0，P1 = 0，P2 = 0，P3 = 0）**。
- 逐项确认首轮全部 8 项问题彻底关闭，未引入新缺陷或回归，变基对齐 `origin/main`（`156b1c5a`）无冲突。

---

## 3. 验证结果与未覆盖限制

- **本地已运行（Windows，均在最终代码与测试修订后通过）**：
  - `pnpm check`：通过
  - `pnpm build:web`：通过
  - `node --test --test-reporter=dot test/cex-wick.test.ts test/cex-wick-setup.test.ts test/cex-wick-thread.test.ts test/cex-wick-orders.test.ts test/cex-wick-venues.test.ts test/cex-wick-claims.test.ts test/daily-report-collector.test.ts test/module-routes.test.ts test/read-view.test.ts web/test/cex-wick-form.test.mjs`：全部通过
  - `node --test --test-reporter=dot web/browser/cex-wick.test.mjs`：通过（`1280×800` 与 `390×844` 双视口覆盖实盘工作台、免 API 观察模式直进、运行中禁展开实盘表单与停机热升级、异常凭据向导恢复，零 `pageerror`/CSP 违例/非 tooltip 内联 `[style]`/横向溢出）
- **Windows 本地未覆盖（交由 Linux GitHub Actions CI 验证）**：
  - `test/service.test.ts`（Windows NTFS 目录 `fsyncSync` `EPERM` 限制）、POSIX 权限检查、`deploy/test-install.sh`、`deploy/test-watch-systemd.sh`、`deploy/test-platform-systemd.sh`
- **真实生产环境未覆盖**：
  - 无 API 密钥服务器启动后实网拉取 Gate / Bitget / Binance 公开行情与 24h 影子录制表现待上线后观察。
