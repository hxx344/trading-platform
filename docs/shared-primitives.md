# 公共基础设施与交易安全框架原语（Wave 3）

本文件记录 Wave 3 在 Layer 0（`src/core/`）收敛的四套可复用公共底座与 `LESSONS.md`（L039 / L093 / L100 / L202 / L204 / L206 / L207 / L208 / L212 / L213 / L214 / L215 / L223 / L227 / L228 / L229 / L230）框架级安全原语。

- **风险等级**：R3（涉及共享 SQLite 事务边界、安全审计库与配额库底座迁移、HTTP 熔断限流与下单安全原语）
- **开发基线与回滚版本**：`v0.311.0`（`d17f5b14`）
- **架构层位**：全部新增原语位于 `src/core/`（`test/architecture.test.ts` Layer 0），仅依赖 Node 内置模块及 Layer 0 基础文件（`src/decimal.ts`、`src/any-signal.mjs`、`src/redact-diagnostic.ts`），零新增第三方依赖、零反向运行边、零循环引用。

---

## 1. R3 四项声明（变更前对齐与回滚契约）

### 1.1 行为边界与用户可见变化

- **对外 HTTP/页面/账本语义零破坏**：本次不改动 `executor-live.sqlite` 任何表结构、不改动页面与 HTTP 路由，不改变既有业务策略的对外行为或降级策略。
- **首批 5 个独立存储平滑迁至 `src/core/sqlite-base.ts`**：
  - `src/service/alert-policy.ts`（`notify.sqlite` 增量表：保留 `busy_timeout=2000`、`cache_size=-256` 及库不可用时降级放行语义）；
  - `src/service/metrics-history.ts`（`metrics-history.sqlite`：保留 `busy_timeout=200`、`cache_size=-512`、`journal_size_limit=4194304`、`temp_store=FILE` 与写入失败告警降级）；
  - `src/service/kill-switch.ts`（`risk-control.sqlite`：保留启动收敛 `in_progress -> unknown`、单飞去重与库故障降级内存兜底）；
  - `src/service/l205-arbiter.ts`（`l205-arbiter.sqlite`：保留 `ensureColumns` 幂等补列、fail-closed 与 `BEGIN IMMEDIATE` 原子预留回滚）；
  - `src/security/db.ts` + `src/security/audit-log.ts`（`security-audit.sqlite`：保留 `synchronous=FULL`、POSIX `0o600` 权限、关闭前 `TRUNCATE` 检查点与哈希链事务提交后再更新内存校验缓存）。
- **首批 1 个限流防护迁至 `src/core/http-guard.ts`**：
  - `src/monitor/binance-funding-guard.ts` 的 5 分钟滑动窗口分级配额与 403 独立冷却逻辑下沉至 `createHttpGuard`，严格保留 `limit <= 200` 自动拆页、L093 游标前进检查与 `BinanceCooldown` 异常语义。
- **新增两套纯 Layer 0 安全原语供后续波次直接复用**：`src/core/alert-hysteresis.ts` 与 `src/core/safety-primitives.ts`。

### 1.2 影响面（按组件与文件）

| 影响组件 | 受影响路径 | 变更性质 |
| --- | --- | --- |
| `executor` | `src/core/sqlite-base.ts`、`src/core/http-guard.ts`、`src/core/alert-hysteresis.ts`、`src/core/safety-primitives.ts`、`src/service/{alert-policy,metrics-history,kill-switch,l205-arbiter}.ts`、`src/security/{db,audit-log}.ts` | 底座抽取与首批 5 存储迁移；表结构与磁盘格式 100% 兼容 |
| `market` | `src/core/http-guard.ts`、`src/monitor/binance-funding-guard.ts` | 资金费限流/冷却下沉复用，对外契约零变化 |
| `control` / `dex` / `mev-worker` | 无直接运行边改动 | 不影响控制面路由、DEX 执行账本及远端 MEV Worker |
| 主执行库 `executor-live.sqlite` | **零触碰** | 不改任何表、索引或迁移逻辑 |

### 1.3 失败表现与无损回滚（回滚基线 `v0.311.0`）

- **坏库 / 权限异常 / 初始化失败**：`openManagedSqlite` 在 PRAGMA 或 `initSql` 任一步抛错时先释放句柄再重抛原错；调用方沿用各自既有的降级或 fail-closed 逻辑（`alert-policy` 降级放行、`metrics-history` 报错降级、`kill-switch` 内存兜底、`l205-arbiter` fail-closed 阻断）。
- **事务异常**：`withImmediateTransaction` 对回滚本身的异常做隔离吞吐，绝不遮蔽原始业务或 SQLite 错误；嵌套调用自动使用 `SAVEPOINT` 防止内层误提交或报错导致外层失锁。
- **网络限流与中止泄漏**：`http-guard` 仅按 scope 隔离冷却，时钟回拨自动按 `maxCooldownMs` 钳制；全部超时与退避均使用 `src/any-signal.mjs` 且在成功路径显式摘除 `abort` 监听器（L206）。
- **回滚步骤（完全无损）**：本批未修改任何既有 SQLite 表结构、配置文件格式或跨进程 IPC 协议。若需回退，直接按标准安装流程切回 `v0.311.0`（`d17f5b14`），保留当前所有 `.sqlite` 与配置文件即可直接启动，无需数据迁移或人工清理。

### 1.4 本次不做与后续边界

- 本次不修改主执行库 `src/store.ts`（`executor-live.sqlite`）、不修改 `src/service/main.ts`、`src/http.ts`、`src/http-operations.ts`、`deploy/` 及前端 `web/`。
- 其余存量模块的 SQLite / HTTP / 告警 / 执行原语接入统一登记至第 6 节 Wave 4 清单，分批灰度迁移。

---

## 2. 公共 SQLite 托管底座（`src/core/sqlite-base.ts`）

| API | 契约与默认护栏 | 固化经验 |
| --- | --- | --- |
| `openManagedSqlite(filePath, opts)` | 默认开启 `WAL`、`busy_timeout=5000`、`synchronous=NORMAL`、`journal_size_limit=4194304`（4 MiB）、`foreign_keys=ON`、`temp_store=FILE`；可选 `cacheSize`、`mkdirParent`（默认 `false`）、POSIX `fileMode`（如 `0o600`）、`checkpointOnClose`、`initSql`。打开或初始化失败时必先 `close()` 再重抛。 | 内存与 WAL 体积治理、L063 |
| `ensureColumns(db, table, cols)` | 校验表名/列名标识符（防注入），核对表存在后对缺失列执行 `ALTER TABLE ... ADD COLUMN`，返回本次新增列名数组；重复调用零副作用。 | 无损增量迁移 |
| `withImmediateTransaction(db, fn)` | 顶层使用 `BEGIN IMMEDIATE`；检测到 `db.isTransaction === true` 时自动改用唯一命名 `SAVEPOINT` 支持嵌套；回调可通过 `tx.rollback()` 无异常主动回滚；任何 `ROLLBACK` 异常绝不遮蔽原错。 | L095、原子提交 |
| `checkpointPassive()` / `runPassiveCheckpoint(db)` | 执行非阻塞 `PRAGMA wal_checkpoint(PASSIVE)`；处于活跃事务或已关闭时安全跳过（`skipped: true`），不阻塞并发读者。 | L049、L202 |
| `close()` | 幂等关闭；若配置 `checkpointOnClose`（如 `TRUNCATE`），在非事务态下 best-effort 执行后再关闭句柄。 | 安全停服 |

---

## 3. 公共交易所 HTTP 限流与退避底座（`src/core/http-guard.ts`）

| API | 契约与安全边界 | 固化经验 |
| --- | --- | --- |
| `createHttpGuard(opts)` | 按 `scopeKey`（默认 host 或 `host:path`，绝不含查询串）隔离滑动窗口配额与熔断冷却；LRU 封顶 `maxScopes=256` 防止无界增长；墙钟回拨时自动清空未来时间戳并按 `maxCooldownMs` 钳制冷却截止。 | WAF 403/429 隔离 |
| `parseRetryAfterMs(header, nowMs, maxMs)` | 同时支持正整数/小数秒与 HTTP-date；无效或过去时刻返回 `null`；支持上界钳制。 | 429/403/418 退避 |
| `computeBackoffMs(attempt, opts)` | 指数退避 + 有界抖动（`jitterRatio`），与 `retryAfterMs` 取较大值后受 `maxMs` 硬限。 | 有界重试（D3） |
| `createBoundedSignal` / `sleepWithSignal` | 严格基于 `src/any-signal.mjs` 组合信号与超时；退避等待在正常完成与中止两条路径均显式移除 `abort` 监听器，零内存泄漏。 | **L206** |
| `boundedResponseStream` / `readBoundedText` / `readBoundedJson` | 校验 `Content-Length` 并通过 `TransformStream` 流式计字节，超限立即取消响应流并抛出 `HttpGuardError('response_too_large')`。 | 内存护栏 |
| `formatSanitizedHttpError(error, opts)` | 复用 `redactDiagnostic` 与 `redactClientAddresses`，并剥离 `Bearer/Basic`、API Key、Secret、Signature、Cookie、64 位十六进制私钥与控制字符后截断。 | **L207 / L215** |

---

## 4. 公共告警迟滞与冷却状态机（`src/core/alert-hysteresis.ts`）

- **迟滞带与双方向**：`direction: 'above'`（`value >= triggerThreshold` 触发，`<= recoverThreshold` 恢复，`recoverThreshold <= triggerThreshold`）与 `'below'`（反向对称）。
- **双重防抖**：触发与恢复各自支持独立 `minConsecutiveHits` 与 `minTriggerDurationMs` / `minRecoverDurationMs`。
- **冷却期节流**：活跃期间重复触发按 `cooldownMs` 节流（冷却期内输出 `suppressed/cooldown`，到期输出 `reminded`）；可选 `retriggerCooldownMs` 抑制恢复后瞬时抖动重触。
- **快照时效与同源证据守卫（L228 / L230）**：
  - `sourceAvailable === false`、`value` 为 `null/undefined/NaN/Infinity`、`snapshotTs` 缺失/过期（`observedAt - snapshotTs > maxSnapshotAgeMs`）/未来偏移超限（`> maxFutureSkewMs`）/相对上一次新鲜样本倒退（`clock_regression`）、`evidenceComplete === false`，或活跃告警恢复时 `sourceId` 与触发时不一致（`requireMatchingSourceForRecovery: true`）——**一律输出 `stale_ignored`，绝不清零 `active`、绝不误报 `recovered`**，同时清零未完成防抖计数防止拼接断裂样本。
- **完整序列化**：`snapshot()` 返回 `version: 1` 纯 JSON 对象；`parseAlertHysteresisSnapshot(raw)` / `restore(raw)` 严格校验字段完整性，坏快照拒绝覆盖。

---

## 5. 交易安全框架级原语（`src/core/safety-primitives.ts`）

### 5.1 三态指令发件箱 `CommandOutbox`（L039 / L093 / L204 / L212 / L229）

- **状态机**：`not_sent -> in_flight -> (confirmed | rejected | unknown)`；其中 `unknown` 可经 `prepareRetry` 复用原号再次进入 `in_flight`，或经核对直接结案为 `confirmed` / `rejected`。
- **原号强制锁定**：网络超时（`network_timeout`）、服务端 5xx（`http_5xx`）、连接中断（`connection_drop`）与崩溃重启（`crash_recovery`）**一律落入 `unknown` 并锁定原 `clientOrderId` 与 `requestId`**。调用 `prepareRetry(key)` 强制返回同一原号（`canRotateId: false`、`mustReconcileFirst: true`）；任何试图更换 `clientOrderId`/`requestId` 或修改 `payloadHash` 的调用立即抛出 `OutboxConflictError`。
- **崩溃重启自动收敛**：`openCommandOutbox(pathOrDb)` 启动时在 `withImmediateTransaction` 中把全部遗留 `in_flight` 原子收敛为 `unknown`（`lastFailureKind = 'crash_recovery'`）并暴露 `recoveredInFlightCount`。
- **L093“查无”硬约束**：`recordQueryProbe` 要求只有完整读取且未见任何冲突/部分回执的空读才递增 `consecutiveEmptyReads`；任一次不完整读清零计数，任一次已见证据永久置 `hasSeenEvidence = true`。`markRejected(..., { kind: 'not_found_verified' })` 强制核验 `!hasSeenEvidence && windowExpired === true && consecutiveEmptyReads >= minEmptyReads`，否则抛出 `OutboxInvariantError`。

### 5.2 单调来源时间与连接代际高水位守卫 `HighWaterGuard`（L208 / L214 / L223）

- **四维跟踪**：`(generation, sourceTsMs, recvTsMs, seq)` 与四态健康判定（`healthy` / `stale` / `disconnected` / `poisoned`）。
- **代际围栏**：`advanceGeneration()` 递增代际并将状态置为 `disconnected`，一切旧代际 WS 延迟回调均以 `stale_generation` 拒绝且不改写水位。
- **防乱序与防未来时间戳毒化**：拒绝 `sourceTsMs <= 0` 或非有限值（L223 禁无时间戳续期）、拒绝 `sourceTsMs - recvTsMs > maxFutureSkewMs`（标 `poisoned` 且**绝不推进水位**，避免单点毒化锁死后续健康行情）、拒绝来源时间倒退 / 同毫秒序号倒退 / 同代际接收时间倒退。
- **L223 三层共识自愈 & L214 持久化续录**：`healWatermark` 要求 `corroboratedCount >= minHealCorroborated`（默认 2）且锚点带新鲜合法非未来时间戳，成功后广播所有 `onWatermarkHealed` 监听器同步节点层、引擎层与 WS 监听器；`seedPersistedWatermark` 支持重启前载入落盘末行时间。

### 5.3 金融数量品牌类型与安全步长数学 `BrandedUnits`（L100 / L208 / L227）

- **编译期品牌类型**：`UnitDecimal`、`NotionalUsd`、`BaseQty`、`QuotePrice`、`BasisPoints`（底层均为 `src/decimal.ts` 18 位定点规范十进制字符串，编译期禁止混传名义额、数量、价格与基点）。
- **边界校验**：安全构造器统一拒绝 `NaN`、`Infinity`、`-Infinity`、非有限字符串、超长小数（>18 位）、负金额/负数量及非正价格，抛出 `UnitValidationError`。
- **精确 BigInt 步长与换算**：
  - `roundStepFloor` / `roundStepNearest`（编译期通过 `NonPriceUnitDecimal` 排除 `QuotePrice`，支持 `half_up` / `half_even`）、`roundStepCeil` 与价格专用 `roundPriceStep`（禁止产出 `0` 价）；
  - `notionalFromQtyPrice`、`qtyFromNotionalPrice`（单次 BigInt 除法零中间舍入漂移）、`applyBasisPoints`（L100 拦截非正界限）；
  - `planSplitBatches`（L227：在 `[minQty, maxQty]` 与 `step` 下为每一笔余单预留最小量，无可行无残仓拆法时显式抛错）。

---

## 6. Wave 4 推广接入进度与类型安全加固

- **Wave 4 风险等级**：R2（公共底座推广、后端/工具链类型加固与编译器严格度提升；零 SQLite schema/行为破坏，严禁触碰主执行库 `src/store.ts`）
- **Wave 4 开发基线与回滚版本**：`v0.312.0`（`2686ae21`）；全部改造不修改既有表结构、配置文件格式与跨进程 IPC 协议，必要时可直接无损回滚至 `v0.312.0`。

### 6.1 公共底座迁移进度表

| 优先级 | 目标模块 / 文件 | 接入原语 | 状态（Wave 4） | 关键语义与兼容说明 |
| --- | --- | --- | --- | --- |
| P1 | `src/monitor/store.ts`、`src/monitor/settlement-store.ts`、`src/service/dependency-history.ts` | `sqlite-base.ts`（`openManagedSqlite` + `withImmediateTransaction` + `checkpointPassive` + `queryRows`） | **已完成** | 100% 保持原 PRAGMA（`busy_timeout` 2000/25/200、`cache_size` -512/-2048/-256、`WAL`/`NORMAL`/`FILE`/4 MiB），接入空闲 PASSIVE 检查点与强类型行读取 |
| P1 | `src/fundingbook/store.ts`、`src/token-regime/store.ts`、`src/options/iv-store.ts`、`src/daily-report/store.ts` | `sqlite-base.ts`（`openManagedSqlite` + `ensureColumns` + `withImmediateTransaction` + `checkpointPassive` + `queryOne`/`queryRows`） | **已完成** | 统一幂等加列（`history_contracts.listed_at`、`token-regime` 扩展列）、嵌套 SAVEPOINT 事务与 503 降级模式；`token-regime` 保持关闭前 PASSIVE 检查点与提交后更新 L214 水位 |
| P1 | `src/monitor/settlement-collector.ts`、`src/var-screener/external-funding.ts` | `http-guard.ts`（`createHttpGuard` + `parseRetryAfterMs` + `createBoundedSignal` + `boundedResponseStream` + `HttpGuardError` + `formatSanitizedHttpError`） | **已完成** | 保留 `settlement-collector` 固定冷却（403=300s、429/418=60s、`backoffFactor=1`、`jitter=0`）与持久化冷却回载；保留 `external-funding` 5–120s `Retry-After`、L206 中止信号清理、BOM 兼容 JSON 读取与 L207/L215 脱敏 |
| P1 | `src/vendor/anthropic-market.mjs` | `http-guard.ts` | 待后续波次 | 本批未改动 `vendor/*.mjs` 外部只读抓取脚本 |
| P2 | `src/cap-yt/alerts.ts` | `alert-hysteresis.ts`（`createAlertHysteresis`） | **已完成** | 全部 6 条阈值告警规则统一复用 `createAlertHysteresis`，保持 `CapYtAlertRuleState` 持久化快照与 L228 `evidenceComplete` 守卫（`pt_buy_window`） |
| P2 | `src/funding-arb/alerts.ts` | `alert-hysteresis.ts`（`createAlertHysteresis`） | **已完成（2d 价差规则）** | 2d 节自选开/平仓价差规则（`watch:open` / `watch:close`）迁至 `createAlertHysteresis`（`sourceAvailable: !row.book.ratioGuarded`），保持 `StoredAlertRuleState` 快照兼容；1/2a/2b/2c 节因含严格 `<`、90s 断档重置、回滚兼容 `flipCount` 与 L230 多候选逻辑，保持原专用实现 |
| P2 | `src/varlighter/margin-guardian.ts` | `alert-hysteresis.ts` | 待后续波次 | 含多级强平保护与杠杆动作耦合，留待专项验证后迁移 |
| P2 | `src/cex-wick/engine.ts`、`src/crossex/engine.ts`、`src/exdiv-arb/engine.ts` | `safety-primitives.ts`（`CommandOutbox`、`BrandedUnits`） | 待后续波次 | 涉及实盘状态机持久化格式，留待独立 R3 专项迁移 |
| P2 | `src/dual-leg/market-reader.ts`、`src/apyx/flash-loop-watcher.ts`、`src/varlighter/recorder.ts` | `safety-primitives.ts`（`HighWaterGuard`） | 待后续波次 | 留待后续波次统一接入 |
| P3 | `src/store.ts`（`executor-live.sqlite`） | 仅在独立 R3 专项评审并验证相邻正式包双向接管后接入 | **禁止触碰** | Wave 4 严格零触碰主执行库 |

> 同步补充 `src/core/sqlite-base.ts` 零强转强类型读取原语：`queryRows`、`queryOne`、`expectSqliteString`、`expectSqliteNullableString`、`expectSqliteNumber`、`expectSqliteNullableNumber`、`expectSqliteEnum`、`expectSqliteNullableEnum`（行/列类型或有限数值不符时显式抛 `TypeError`，绝不静默降级）。

### 6.2 `lint:ts` 基线压降与 `tsconfig.json` 加固记录（Wave 4 `w4-ts-hardening`）

- **`as unknown as` 基线压降**：
  - 切片范围内（后端 `src/` 排除 `src/apyx/**` 与 `src/service/main.ts`，及全部 `tools/`）：**89 → 0**（**47 → 0 文件，100% 清零**），通过强类型 SQLite 行解码器、运行时类型守卫 / 窄解析器、`adaptNativeWebSocket` + `LowLatencyWebSocket` 类适配器与 `Reflect` 运行时守卫替换全部双重强转。
  - 全仓 `scripts/lint-ts.mjs` 基线总额：本切片单独收紧 **114 → 25**（**63 → 16 文件**）；与 `w4-split-apyx`（消除 `src/apyx/flash-loop-engine.ts` 1 处）及 `w4-modular-assembly`（消除 `src/service/main.ts` 3 处与 `web/src/*` 6 处）合入并统一收紧后，Wave 4 最终压降至 **15 处 / 10 文件**（`src/apyx/*` 5 处 + `web/src/*` 10 处，0 可收紧余量）。
- **遗留显式 `any` 基线压降**：**2 → 1**（消除 `src/asset/sources/http.ts` 的 `Record<string, any>` 并升级全部调用方为 `Record<string, unknown>`；保留 `src/vendor/decimal.d.mts` 1 处上游 `decimal.js` v10.6.0 原样 MIT 类型声明）。
- **`tsconfig.json` 严格编译选项加固**：在既有 `strict: true`、`noFallthroughCasesInSwitch: true`、`erasableSyntaxOnly: true`、`verbatimModuleSyntax: true` 基础上，零回归启用 `noImplicitOverride: true`（补齐 `src/varlighter/lead-streams.ts` 4 处 `override` 修饰符）、`forceConsistentCasingInFileNames: true`、`allowUnreachableCode: false`、`allowUnusedLabels: false`。
