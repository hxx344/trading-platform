# 平台级 L205 账户/标的占用锁与跨策略名义配额仲裁（R3）

本文档记录平台级 L205 仲裁层的 R3 设计、7 类在用执行域覆盖矩阵（原 `cex-wick` 已于 `v0.326.0` 下线，库中遗留配额行静默跳过不触发 fail-closed）、配额持久化结构、受控 HTTP 契约以及回滚基线。

## 1. R3 四项说明

### 1.1 用户可见行为变化

- **跨策略标的占用统一仲裁**：原先分散在 `src/service/main.ts`、`src/apyx/l205-coordinator.ts` 中的点对点互锁收敛到平台级 `L205Arbiter`，并补齐 **`crossex`**、**`options`**、**`fundingbook`** 与 **`oil`/`hynix`/`goldoil`** 双腿执行器双向互锁，全部 7 类在用执行域在同一 `(venue, accountKey, symbol)` 上自动互斥（本地执行库合约锁与原生跨所规则读取抽离至 `src/service/local-l205.ts`）。
- **Fail-Closed 故障阻断与 L084 平仓保护**：开仓路径下任一已注册 L205 提供方读取抛错、状态库降级、畸形合约锁、账户锁缺失或初始化未核实时，默认拒绝同账户（或全局）新开仓/发单请求，返回明确冲突来源与脱敏原因，不静默放行；减险平仓（`action='close'`）与已成交期权的永续对冲仍核查同账户实际占标与明确共享该账户的异常状态，但绝不被无关模块的全局故障或开仓配额阻断（守 L084 / L227）。
- **跨策略名义配额仲裁（7 域全覆盖）**：新增单策略、账户级或「策略 + 账户」三档名义配额上限（`maxNotionalUsd`）。默认不配置任何上限时**不额外拦截已有策略**；配置后覆盖全部 7 类执行域（含 `oil`/`hynix`/`goldoil`、`native-spread`、`apyx`、`exdiv-arb`、`crossex`、`options`、`fundingbook`；旧库中已下线 `cex-wick` 配额行静默跳过并保留磁盘），在预览/开仓前同步预留并防并发超扣（跨所双腿对冲按策略级计一次单边名义、各账户分腿计各自实际名义，绝不 2× 双扣），事务回滚或任务结清解锁时释放预留。减险/平仓单（`close` / `reduce`）不受开仓配额阻断（守 L084）。
- **受控只读与配额接口**：新增 `GET /api/risk/l205`（全字段脱敏，供页面总览与驾驶舱读取）与 `POST /api/risk/l205/quotas`（设置/清除名义配额上限），均仅对登录页面会话开放，只读 API 令牌一律返回 `403 read_only`。

### 1.2 影响面

- **新增模块与文档**：
  - `src/service/l205-arbiter.ts`：归一化键、提供方注册表、确定性 fail-closed 仲裁、`l205-arbiter.sqlite` 配额与 TTL 预留槽位存储、脱敏快照。
  - `src/service/l205-wiring.ts`、`src/service/local-l205.ts`：全部 7 类在用执行域提供方注册、本地执行库 L205 读取与发单前钩子封装。
  - `docs/l205-arbiter.md`、`test/l205-arbiter.test.ts`。
- **接入接线与最小钩子**：
  - `src/service/main.ts`：以极简接线调用 `wireL205Arbiter`，移除内联分散互调，停服与异常启动路径均关闭 `l205-arbiter.sqlite`。
  - `src/http-operations.ts`：挂载 `GET /api/risk/l205` 与 `POST /api/risk/l205/quotas`（均二次校验 `access === 'session'`，不在 `READ_TOKEN_ROUTES`）。
  - `src/apyx/l205-coordinator.ts`、`src/service/apyx.ts`：在保留 CoW/Flash-Loop 共享 STRCUSDT 子账本、串行对冲队列与 ADL 减仓上限公式基础上接入 `platformConflictCheck` 与 `l205Status()`。
  - `src/crossex/service.ts`、`src/crossex/execution.ts`：新增纯本地只读 `l205Claims()` 与开仓前 `checkL205` 钩子（不动 RPI 挂单/撤单/IOC 对冲/恢复状态机）。
  - `src/options/engine.ts`、`src/service/options.ts`：新增纯本地只读 `l205Claims()` 与开仓/永续对冲前 `checkL205Order` 钩子。
  - `src/fundingbook/engine.ts`、`src/service/fundingbook.ts`：新增纯本地只读 `l205Claims()` 与 `round()` 落盘前 `checkL205Order` 钩子。
  - `src/legs/executor.ts`、`src/legs/acceptance.ts`、`src/executor.ts`、`src/native-spread/executor-runtime.ts`、`src/native-spread/execution-module.ts`：新增可选 `checkExternalConflict` 钩子覆盖 `oil`/`hynix`/`goldoil`/`native` 预览（含名义配额只读校验）与确认阶段（写事务失败/四腿第 2 组失败自动回滚预留，结清/人工确认解锁后释放预留），`native` 冲突检查透传 `action` 守 L084，不新增跨层依赖（通过 `test/architecture.test.ts`）。
  - `src/exdiv-arb/executor.ts`、`src/service/exdiv-arb.ts`、`src/apyx/exec-engine.ts`、`src/apyx/flash-loop-engine.ts`：补齐实盘开仓名义配额与坏库 fail-closed 拦截（平仓/减杠杆/对冲豁免）。
- **独立数据库**：`<data-dir>/l205-arbiter.sqlite`（`CREATE TABLE IF NOT EXISTS`，WAL + `journal_size_limit=4194304`），不修改 `executor-live.sqlite` 或其他任何既有业务库表结构。
- **未触碰目录/文件**：`web/`、`deploy/`、`src/security/`、`src/sessions.ts`、`src/login-password.ts`、`src/service/global-risk.ts`、`src/service/kill-switch.ts`、`src/service/service-log.ts`、`src/service/metrics-history.ts`。

### 1.3 失败行为与回滚

- **提供方异常 / 未知态**：
  - 提供方 `read()` 抛错或返回非法结构 → 全局 fail-closed，阻断所有其他执行域的新开仓/发单；
  - 提供方返回 `status: 'degraded' | 'unknown'` 且声明 `affectedAccounts` → 对受影响 `(venue, accountKey)` 严格 fail-closed，不误伤无关场所；未声明 `affectedAccounts` 时按全局 fail-closed 处理。
- **`l205-arbiter.sqlite` 异常**：
  - 打开或写入失败不阻断服务启动，但配额仲裁进入 fail-closed：`reserveQuota` / `checkQuotaAvailable` 返回 `l205_store_unavailable`，`POST /api/risk/l205/quotas` 返回 `503`，`GET /api/risk/l205` 标记 `storeAvailable: false, failClosed: true`。
- **首次引入时的回滚基线**：**`v0.310.0`**。#246 的回退基线为 `v0.358.0`，须先按第 4 节核清任务。
  - 由于不修改任何既有 SQLite 表结构或 `config.json` 格式，回退至 `v0.310.0` 时旧版完全忽略 `<data-dir>/l205-arbiter.sqlite`，无需数据迁移或手工改配置，回滚无损。

### 1.4 本次不做而单独登记的事项

- 总览页额度表单已随当日亏损熔断一并实现，账户级上限的页面限制见 [loss-breaker.md](loss-breaker.md)。
- `fundingbook` 当前一期仍为模拟盘规划（未绑定真实交易所 UID 凭据）；未来接通实盘账户映射时，通过 `L205WiringSources.resolveFundingBookAccountKey` 将逻辑账户名映射到真实 `<venue>:mainnet:<uid>` 即可无缝复用本仲裁层。

---

## 2. 统一归一化键与脱敏规则

### 2.1 键归一化 `(venue, accountKey, symbol)`

- **`venue`**：统一小写（如 `binance`、`bybit`、`okx`、`gate`、`bitget`、`hyperliquid`、`hl-xyz`、`variational`、`aster`、`lighter`、`rh-lighter`、`deribit`、`gate-crossex`），通配符为 `'*'`。
- **`accountKey`**：统一为 `<venue>:<env>:<accountId>`（EVM `0x...` 地址转小写），自动剥离 Apyx `hedgeAccountKey` 尾部模式后缀（`:standard` / `:portfolio-margin` / `:unified` / `:cross` / `:isolated` / `:one-way`），使 Apyx 与 oil / native-spread / exdiv-arb 在同一 Binance UID 上严格对齐；不同账户 UID 永不合并。
- **`symbol`**：
  - 剥离 CrossEx 前缀（`GATE_FUTURE_` / `BINANCE_FUTURE_` / `OKX_FUTURE_`）；
  - 保留 HIP-3 带前缀合约（`XYZ:NVDA`）与期权合约（`BTC-25DEC26-100000-C`），不与永续合约混淆；
  - 统一 `BTC_USDT` / `BTC-USDT-SWAP` / `BTC-PERP` / `BTC` 为 `BTCUSDT`，CEX `BTCUSDC` 与 `BTCUSDT` 保持独立。

### 2.2 脱敏规则

- `accountMasked`：数字/字符串 UID 掩码为 `***<后4位>`（短于等于 4 位为 `***`），EVM 地址掩码为 `0x1234...abcd`。
- `accountRef`：`acct-<sha256(l205:<accountKey>) 前 12 位 hex>`，用于区分尾号相同的脱敏账户，不可逆。
- `scopeId`：`module:<module>`、`account:<accountRef>` 或 `module_account:<module>:<accountRef>`，用于安全回指配额项（支持无明文 UID 清除/更新）。
- 错误与原因文本经 `sanitizeL205Reason` 过滤 URL、Bearer Token、64 位十六进制私钥、`apiKey/secret/passphrase/uid` 键值对及原始 `<venue>:<env>:<uid>` 片段。

---

## 3. 7 类执行域覆盖矩阵

| 执行域 | 提供方键 | 占用声明来源 | 发单前仲裁点 | 异常 / 未决 fail-closed | 原有 L205 语义保留 |
| --- | --- | --- | --- | --- | --- |
| 原油 / 海力士 / 金油 | `oil`（覆盖 `oil`/`hynix`/`goldoil`） | `executor-live.sqlite` 非 native `locks`（按前 3 冒号解析保留 HIP-3 `XYZ:NVDA`）、`oil-rules.sqlite` 活跃/持仓/待核实规则 | `legs/executor.ts` `planPair`/`previewRebalance`/`previewFourLeg` 预览配额与 `confirm`/`confirmFourLeg` 事务占额（失败回滚、结清解锁后释放） | `oil-rules` 不可用或 `locks` 含畸形锁行时 fail-closed | 保留 `locks`、`checkHynixRebalance` 与四腿确认原子事务；平仓不受无关模块故障与开仓配额阻断 |
| 原生跨所 | `native-spread` | `executor-live.sqlite` `native` 锁（完整保留 `hl-xyz` 含冒号标的）、`native_spread_rules (ended=0)`、`native_adl_incidents` 未结清事件的两腿原账户与合约（待人工确认也占用） | `prepareNative`、`startNative`、`checkManualOwnership`（透传 `action`）、预览/确认配额预留 | 规则 JSON 损坏、缺少 `symbol` 或 `locks` 畸形时触发 fail-closed | 保留 `apyx_busy` / `exdiv_arb_busy` 409 错误码与 L084 平仓豁免 |
| Apyx（STRC/Morpho） | `apyx` | `ApyxManager.l205Status()`（CoW + Flash-Loop `busySymbols` 与绑定账户） | `ApyxL205Coordinator` 激活校验（`beginActivation`/`commitActivation`）+ CoW 买单梯队预检与下单预留 + Flash-Loop 开仓预检与广播前原子预留（卖单/还款/减杠杆/平空豁免） | CoW 或 Flash-Loop 降级/账本离线或配额库不可用时 fail-closed | 保留双引擎共享 STRCUSDT 子账本、按账户串行对冲队列与 `computeSafeCloseShortCap` |
| 除息套利 | `exdiv-arb` | `ExDivArbManager.busySymbols()`（复用 oil Binance 的活跃持仓/在途任务/待核异常） | `exdivExternalOilConflicts`（透传 `action`）+ `exdivQuotaCheck` 实盘开仓预览只读校验与确认事务预留（事务失败回滚、执行结束释放；平仓豁免） | `exdiv-arb.sqlite` 或配额库降级时对共享 oil Binance fail-closed | 保留远端 Binance 持仓/挂单核查与 HL-XYZ 签名器隔离 |
| CrossEx | `crossex` | `CrossExService.l205Claims()`（Gate/CrossEx 同 UID `KORUUSDT` 持仓/任务/挂单/杠杆） | `command('start')`、`command('control','resume')`、`executeBatch` 开仓前（FOK & RPI） | 账本不可写或同 UID 账户锁缺失时对 `gate` & `gate-crossex` fail-closed | 不阻断平仓与已成首腿的即时对冲，不动 RPI 撤单与恢复状态机 |
| 期权 | `options` | `OptionsEngine.l205Claims()`（Bybit `BTCUSDT` 永续对冲及活跃期权任务） | `startTask` 受理开仓前原子预留配额（任务结束释放）；已成交后 `runHedge` 仅做同账户 `BTCUSDT` L205 占标检查，免受开仓配额阻断（L084/L227） | 已配置但尚未启动成功或对账异常且有未决永续对冲时对 Bybit UID fail-closed | 已成交期权不会被开仓配额打断导致裸露 Delta 敞口，不破坏期权腿结清 |
| 资金费组合 | `fundingbook` | `FundingBookEngine.l205Claims()`（多所多账户活跃仓位与 `solving` 在途求解） | `round()` 最终 `commitRound` 前（最后一次 `await` 之后同步核对并单事务原子预留） | 账本/参数处于恢复阻断或库打开失败时 `status='degraded'` fail-closed | 冲突或配额不足时抛出 `FundingBookError(409, 'l205_conflict')` 并保留原账本不落盘 |

---

## 4. 跨策略名义配额仲裁（`l205-arbiter.sqlite`）

### 执行器在途任务（R3，#246）

原油、海力士、金油及原生跨所的在途开仓额度直接取自执行器库。预览、确认、其他策略申请额度与风险快照均读取 `jobs.final = 0` 与 `locks.job_id` 的并集，按任务去重。旧记录按原生标记或两腿标的还原市场。每项任务按确认时的最大单腿名义金额计算一次，每个涉及的账户也各计一次。确认与任务写入使用同一执行器连接和事务，四腿的第二组须合计第一组，任一组失败时整体回滚。

只要任务未结或仍持锁，经过 60 秒、重启和进入 `attention` 均保留额度。任务结清或人工确认释放合约锁后解除占用。升级前旧执行器确认留下的短时预留不重复计入，仍按原时限清理。其他策略的短时预留继续按下节累计。任务读取或归属还原失败时拒绝新增开仓，快照标记不可用，减险仍按原有条件核查。回退前须暂停新增风险并核清在途，基线及改动文件见[执行器说明](executor.md)。

### 短时预留与配额存储

- SQLite 配置：`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA journal_size_limit=4194304;`
- 表结构（均为 `CREATE TABLE IF NOT EXISTS`）：
  - `l205_quotas(scope_key PRIMARY KEY, scope_id UNIQUE, scope_kind, module_key, venue, account_key, max_notional_usd, updated_at)`
  - `l205_reservations(reservation_id PRIMARY KEY, group_id, scope_key, module_key, venue, account_key, symbol, notional_usd, module_notional_usd, created_at, expires_at, reason)`
- **三档作用域与多腿去重口径**：
  1. 策略级：`module:<module>`（按 `SUM(module_notional_usd)` 统计；跨所双腿/套利单只在首行记录单边 `module_notional_usd`，绝不因多腿而 2× 重复累加）
  2. 账户级（跨策略共享）：`account:<normalizedAccountKey>`（按每账户实际挂腿 `SUM(notional_usd)` 统计）
  3. 策略 + 账户级：`module_account:<module>:<normalizedAccountKey>`（按该策略在该账户实际挂腿 `SUM(notional_usd)` 统计）
- **防并发超扣与防孤儿锁**：
  - `reserveQuota` / `reserveOrderQuota` 在单次同步 `BEGIN IMMEDIATE ... COMMIT` 事务内完成：清理过期预留（`expires_at <= now`）→ 汇总全部适用档位的活跃预留总额 → 任一档位超限即 `ROLLBACK` 并返回 `{ ok: false, code: 'l205_quota_exceeded', remainingNotionalUsd, reason }` → 通过则原子写入共享 `group_id` 且带 TTL 的预留记录。
  - `releaseQuota(reservationId)` 按 `group_id` 一次性释放整笔任务预留；事务回滚或任务终态时主动释放，若进程崩溃或未决，TTL 到期后自动回收，避免永久孤儿锁。

---

## 5. 受控 HTTP 接口契约

两条接口均**不在 `READ_TOKEN_ROUTES` 白名单中**，且在处理器内二次校验 `access === 'session'`。

### 5.1 `GET /api/risk/l205`

- **鉴权**：仅登录页面会话可访问；未登录 `401`；只读令牌 `403 read_only`；不接受查询参数（带 query 返回 `400 invalid_query`）。
- **返回（全脱敏，0 外网请求）**：
  ```json
  {
    "updatedAt": 1766000000000,
    "failClosed": false,
    "storeAvailable": true,
    "storeError": null,
    "providers": [
      { "module": "oil", "status": "ok", "claimCount": 0, "error": null, "affectedAccounts": [] }
    ],
    "claims": [
      { "module": "crossex", "venue": "gate", "accountMasked": "gate:mainnet:***8899", "accountRef": "acct-...", "symbol": "KORUUSDT", "kind": "position", "reason": "..." }
    ],
    "conflicts": [
      { "kind": "overlap", "venue": "binance", "accountMasked": "binance:mainnet:***8899", "accountRef": "acct-...", "symbol": "BTCUSDT", "modules": ["exdiv-arb", "native-spread"], "reason": "..." }
    ],
    "quotas": [
      { "scopeId": "module:exdiv-arb", "scopeKind": "module", "module": "exdiv-arb", "venue": "*", "accountMasked": "*", "accountRef": "*", "maxNotionalUsd": 50000, "usedNotionalUsd": 10000, "remainingNotionalUsd": 40000, "activeReservations": 1, "updatedAt": 1766000000000 }
    ],
    "activeReservationCount": 1
  }
  ```

### 5.2 `POST /api/risk/l205/quotas`

- **鉴权**：仅登录页面会话 + `x-pa-executor: 1` + `content-type: application/json`；缺头返回 `403 csrf`；只读令牌返回 `403 read_only`。
- **请求体**（严格 `exactKeys`）：
  - 设置策略级上限：`{ "module": "exdiv-arb", "maxNotionalUsd": 50000 }`
  - 设置账户级上限：`{ "venue": "binance", "accountKey": "binance:mainnet:10008899", "maxNotionalUsd": 100000 }`
  - 设置策略+账户上限：`{ "module": "options", "venue": "bybit", "accountKey": "555666", "maxNotionalUsd": 25000 }`
  - 清除上限：`maxNotionalUsd: null`（支持传 `scopeId` 或原范围字段）
- **校验**：`module` 须为合法模块键或 `'*'`（非法返 `400 invalid_module`），`maxNotionalUsd` 须为正有限数（`<= 1_000_000_000`）或 `null`（非法返 `400 invalid_notional`）。
- **返回**：`{ updatedAt, cleared, quota, quotas }`（全脱敏，无完整 UID）。

---

## 6. 2026-12 归属隔离与停用模块托管围栏加固（R3，回滚版本 `v0.392.2`）

- **用户可见行为**：
  - **原生规则持仓账户精确归属**：`native-spread` L205 提供方与本地 `readLocalVenueL205` 优先提取 `native_spread_rules.principals[].accountKey` 申报账户范围与标的占用，仅精确匹配目标 `accountKey` 前缀（畸形锁记录 fail-closed，标的统一经 `normalizeL205Symbol` 归一化），消除同所异 UID 误锁及删号/换绑后原持仓账户漏锁。
  - **除息双子库独立子归属互锁**：`exdiv-arb` 主库与 `exdiv-bitget-koru` 四腿子库在保持对外 `module: 'exdiv-arb'` 配额与视图契约不变的前提下，按内部 `subOwner`（`exdiv-arb` vs `exdiv-bitget-koru`）隔离自豁免与子库降级影响范围，双向拦截共享 `oil` Binance 账户的同标的占用重叠与单子库损坏下的盲目认领。
  - **停用 `oil` 模块时的托管账户围栏**：`disabledModules` 停用 `oil` 时，`configuredOilAccounts` 只读身份透传至 `wireL205Arbiter` 与 `assembleDomainRuntimes`，保持托管 OKX/Binance 的 `platformOkxAccountKey`、`oilBinanceBinding`、`legacyOkxBlocker` 与降级 fail-closed 围栏持续生效，同时不向业务引擎注入已停用模块交易凭据。
- **影响面与待改文件**：`src/service/{l205-arbiter,l205-wiring,local-l205,main,domain-assembly,exdiv-arb,native-accounts-assembly}.ts` 及 `test/{l205-*,exdiv-*}.test.ts`。`l205-arbiter.sqlite` 零表结构与配额模块键变更。
- **失败路径与回滚版本**：畸形锁、缺标的规则或任一共享账户子库降级均 fail-closed 阻断新开仓与全户实仓认领；零持久化 schema 变更，可直接无损回滚至 `v0.392.2`（兼容 `v0.392.1` / `v0.391.2`）。
- **范围外事项**：不变更 `GET /api/risk/l205` 与 `POST /api/risk/l205/quotas` 外部字段及 `L205_MODULE_KEYS` 枚举，不修改前端 `web/src/*`。
