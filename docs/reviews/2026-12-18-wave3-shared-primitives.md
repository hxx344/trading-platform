# Wave 3：公共基础设施与交易安全框架原语（w3-shared-primitives）

2026-12-18，R3。回滚基线：**`v0.311.0`**（主工作树与 `origin/main` 均位于 `d17f5b14` / `v0.311.0`，研发分支亦从 `d17f5b14` 分叉）。全部新增底座位于 Layer 0（`src/core/`），未触碰主执行库 `executor-live.sqlite`、配置文件格式、HTTP 路由或前端页面；首批 5 个已迁移独立存储（`alert-policy`、`metrics-history`、`kill-switch`、`l205-arbiter`、`security/{db,audit-log}`）与 `binance-funding-guard` 保持原有表结构、磁盘格式、`0o600` 权限与降级/fail-closed 语义；回退至 `v0.311.0` 零迁移、完全无损。详见 [docs/shared-primitives.md](../shared-primitives.md)。

## 范围与方法

- 独立只读审查：由 `w3-verifier-core` 按 `docs/code-review.md` D1–D7 及 `LESSONS.md`（L039、L093、L100、L202、L204、L206、L207、L208、L212、L214、L215、L223、L227、L228、L229、L230）对研发分支 `swarm-w3-shared-primitives-2d864660` 进行两轮审查——首轮深审 `d17f5b14..25d0d586`（`R1_SHA=25d0d586`，#101 → #103 检出 2 P0 + 3 P1 + 4 P2），增量复审 `25d0d586..d1c8ca76`（`FIX1_SHA=d1c8ca76`，#105 → #107 批准，P0=0、P1=0、P2=0）。
- 主工作树合入：在最新 `origin/main`（`d17f5b14` / `v0.311.0`）上零冲突 cherry-pick 至 `68e37c71`（首版，原 `25d0d586`）与 `15416c7c`（R3 修复，原 `d1c8ca76`）。
- 实际改动文件（`git diff --name-only d17f5b14..15416c7c`，共 14 个）：
  - 新增（6 个）：`docs/shared-primitives.md`、`src/core/{alert-hysteresis,http-guard,safety-primitives,sqlite-base}.ts`、`test/shared-primitives.test.ts`
  - 修改（8 个）：`scripts/test-durations.json`、`src/monitor/binance-funding-guard.ts`、`src/security/{audit-log,db}.ts`、`src/service/{alert-policy,kill-switch,l205-arbiter,metrics-history}.ts`

## 首审发现与增量闭环（#101 -> #103 -> #105 -> #107）

| 等级与编号 | 触发与影响 | 修复与失败路径验证（`25d0d586..d1c8ca76` / `15416c7c`） |
| --- | --- | --- |
| P0-1 | `src/core/safety-primitives.ts` `CommandOutbox` 在 `updateInFlight` 未清零历史 `consecutive_empty_reads`、`in_flight` 态 `recordQueryProbe` 仍累加空读；`markRejected` 未校验 `minEmptyReads` 且未知 `kind` 缺少兜底，可能绕过 L039/L093/L212 查无防线误标 `rejected` 并放行换号重发 | `updateInFlight` 重置 `consecutive_empty_reads = 0`；`recordQueryProbe` 在 `in_flight` 仅记录已见证据不累加空读；`markRejected` 严格校验 `minEmptyReads` 为 `>= 1` 安全整数并对未知 `kind` 抛 `TypeError`（`markUnknown`/`recordSendOutcome` 同理校验枚举）；补齐第 2 轮重发清零与非法入参失败路径单测 |
| P0-2 | `src/core/http-guard.ts` `formatSanitizedHttpError` 漏脱敏非 Bearer/Basic 的 `Authorization` 方案、多对分号 `Cookie`/`Set-Cookie`、复合/交易所凭据键名与 `opts.scope`；`sanitizeOutboxText` 仅调 `redactDiagnostic` 致凭据明文落库 `safety_command_outbox`（违 L207/L215） | 扩充 `formatSanitizedHttpError` 覆盖任意 `Authorization: <scheme> <cred>`、整段 `Cookie`/`Set-Cookie`、复合及交易所凭据键名、裸 64 位十六进制私钥与 `opts.scope` 去控制字符（无 ReDoS）；`sanitizeOutboxText` 直接复用 `formatSanitizedHttpError`；补齐脱敏与发件箱落库零泄露单测 |
| P1-1 | `src/core/safety-primitives.ts` `HighWaterGuard.evaluate` 将 `invalid_timestamp` 毒化判定置于代际围栏前，旧代际异常回调可误毒化健康代际；显式非法 `seq` 静默降为 `null` 且同毫秒无 `seq` 样本会清空 `highWaterSeq`（违 L223/L214） | 先校 `sample.generation`（旧/未知代际直接拒收且绝不置 `poisoned`），仅当前代际判毒化；显式非法 `seq` 以 `invalid_seq` 拒收；`allowEqualSourceTsWithoutSeq=true` 同毫秒无 `seq` 保留既有 `highWaterSeq`；补齐对应失败路径断言 |
| P1-2 | `src/core/alert-hysteresis.ts` 在 `triggerThreshold === recoverThreshold` 时边界无限震荡；活跃态异源样本（非恢复区）绕过 `source_mismatch` 检查污染 `lastFreshSnapshotTs` 与 `recoverStreak`（违 L228/L230） | 恢复条件改为 `!isTriggerCondition(rawValue) && isRecoverCondition(rawValue)` 消除等阈值震荡；活跃态全区间统一先拦截 `source_mismatch` 且不推进 `lastFreshSnapshotTs`、不扰动 `recoverStreak`；补齐等阈值与多源交错单测 |
| P1-3 | `src/core/http-guard.ts` `guardedFetch` 同时传 `init.signal` 与 `opts.signal` 时静默丢弃 `opts.signal`（违 L206） | `compositeParent`、`attemptSignal` 与 `anyParentAborted` 统一经 `anySignal` 组合 `[init.signal, opts.signal, lifetimeSignal]`；补齐双信号中止回归单测 |
| P2-1 | `src/core/sqlite-base.ts` `PRAGMA journal_mode = WAL` 在 `busy_timeout` 之前执行，并发开库可能在默认 0ms 超时下直抛 `SQLITE_BUSY` | 将 `PRAGMA busy_timeout` 提前到 `PRAGMA journal_mode = WAL` 之前 |
| P2-2 | `src/core/http-guard.ts` LRU 淘汰前未 `pruneBucket` 可能误杀活跃冷却桶；503 等非冷却状态长 `Retry-After` 被先截短至 `maxRetryWaitMs` 继续重试 | 淘汰前先 `pruneBucket(item, at)`；非冷却状态按未截断原始 `Retry-After` 判断，超 `maxRetryWaitMs` 直接返回响应；补齐双项回归单测 |
| P2-3 | `src/core/safety-primitives.ts` `openCommandOutbox` 在 `prepare`/`convergeInFlight` 失败未关闭自建句柄；`roundStepFloor`/`roundStepNearest` 允许传入 `QuotePrice` 可能产出 `'0'` 价 | 建表/收敛失败 `catch` 关闭 `ownsManaged`；引入 `NonPriceUnitDecimal` 在编译期排除 `QuotePrice`（强制走 `roundPriceStep`）并补 Windows 句柄释放与类型测试 |
| P2-4 | `src/core/alert-hysteresis.ts` `parseAlertHysteresisSnapshot` 对类型/枚举非法字段静默置空，与文档契约不一致 | 对非 `null` 但类型/枚举非法的字段一律返回 `null` 拒绝坏快照，并补坏快照回归单测 |

增量复审确认 P0=0、P1=0、P2=0（#107）。

## 已运行

- **独立复审实测（`swarm-w3-shared-primitives-2d864660` / `d1c8ca76`，#107）**：
  - `pnpm check`：通过（exit 0）；`pnpm run lint:ts`：生产 1150 / 测试 514，0 违规（`as unknown as` 114/114，遗留 `any` 2/2）；`git diff --check 25d0d586..d1c8ca76`：通过（exit 0）。
  - 10 套核心与回归单测：121/121 全部通过（0 失败、0 跳过）。
- **主工作树合入后回归（`d17f5b14..15416c7c`）**：
  - `pnpm check`：通过（exit 0）。
  - `pnpm run lint:ts`：通过（生产文件 1150 个、测试文件 514 个，0 违规，`as unknown as` 114/114，遗留 `any` 2/2，耗时 2252 ms）。
  - 10 套核心与回归单测（`test/shared-primitives.test.ts`、`test/architecture.test.ts`、`test/any-signal.test.ts`、`test/alert-governance.test.ts`、`test/metrics-and-logs.test.ts`、`test/global-risk.test.ts`、`test/l205-arbiter.test.ts`、`test/security-audit.test.ts`、`test/oil-funding-guard-and-mem.test.ts`、`test/executor-modules.test.ts`）：**121/121 全部通过**（0 失败、0 跳过，耗时 24.29 s）。
  - `git diff --check`：通过（exit 0）。

## 未运行

- 全量 `pnpm test`、Linux POSIX `0o600` 文件权限与 `systemd` 实机验收、真实交易所账户实盘接口（当前为 Windows PowerShell 5.1 本机环境，待后续统一合入发版时由 Linux CI 覆盖）。
