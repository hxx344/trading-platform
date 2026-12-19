# 安全加固：TOTP 2FA、持久化防爆破、高危二次校验、不可篡改审计与密钥轮换

风险等级：**R3（高风险，涉及鉴权、凭据边界、独立状态库与高危资金写接口保护）**  
回滚基线：**`v0.310.0`**（零改动 `executor-live.sqlite` 与 `config.json`，回退旧版本后忽略新增的 `totp.json` 与 `security-audit.sqlite`，服务照常启动，无迁移与锁死风险）。

---

## 1. R3 变更前对齐（四项必写）

### 1.1 用户可见行为变化

1. **TOTP 两步验证（2FA）**：
   - 未开启 2FA 时 100% 保持现有单密码登录与 `access-url` 链接登录行为，绝不锁死现有部署。
   - 在「设置 → 安全加固与密钥轮换」开启 2FA 时，页面展示一次性 Base32 密钥与 `otpauth://` URI，需先输入验证器生成的 6 位 TOTP 码完成绑定确认；确认后一次性展示 8 个 `XXXX-XXXX` 一次性恢复码，之后不可再查看原文。
   - 开启 2FA 后，密码登录提交后若尚未携带验证码，服务端返回 `401`（含 `totp_required` 标记与短时一次性挑战），登录页平滑展示 6 位动态验证码 / 8 位恢复码输入框；`access-url` 应急登录链接始终保留并可解除防爆破锁定。
2. **持久化防爆破**：
   - 登录密码、2FA 验证码与高危二次校验失败计数及退避锁定持久化至独立库 `<dataDir>/security-audit.sqlite`（`login_throttle` 表），服务重启后不丢失未到期的锁定状态。
   - 保留既有按来源 IP（IPv6 归并 `/64`，IPv4-mapped 归并 IPv4）与全局退避语义，以及 `access-url` 立即解除锁定能力。
3. **高危写操作后端分级二次校验与前端全局弹窗闭环（Step-Up）**：
   - 开启 2FA 后，后端对高危写接口强制校验请求头 `x-pa-stepup-token`（含版本化写入口 `/api/trade-requests/v1/write/*` 规范化拦截），覆盖：
     - **实盘开平与配置（`live_start`）**：开实盘/确认实盘下单含 `/api/exdiv-arb/auto-rules`、`/api/exdiv-arb/koru-rebalance/config` 与 `/api/exdiv-arb/settings`，实盘配置含 `POST /api/apyx/exec/config`、`POST /api/apyx/flash-loop/config`、`POST /api/mev/settings`、`POST /api/mev/tokens`、`POST /api/varlighter/settings`、`POST /api/varlighter/commands/settings`、`POST /api/varlighter/commands/v1/settings`，调杠杆，以及任务接管 `POST /api/jobs/:id/adopt-strategy`；
     - **强平与急停/释放（`force_unwind`）**：人工强平、急停、修改跨策略 L205 保证金配额 `POST /api/risk/l205/quotas`，以及 `POST /api/jobs/:id/release-strategy`、`POST /api/jobs/:id/confirm-not-created`；
     - **凭据、更新与安全策略（`wallet_credential` / `security_policy`）**：钱包/私钥/RPC 与交易所凭据导入及移除含 `/api/varlighter/live/keys*`、`/api/apyx/{flash-loop,exec}/wallet/rpc`、`/api/mev/setup/rpc`，Variational 会话录入与刷新（`POST /api/monitor/oil/exchanges/variational/session`、`POST /api/monitor/oil/exchanges/variational/session/refresh`、`POST /api/native-spread/var-session/refresh`、`POST /api/asset/variational/session/refresh`），在线更新应用 `POST /api/update/apply`，授权/部署金库，关闭 2FA/重置恢复码，已激活二次校验时的 `/api/security/totp/{setup,confirm}` 与 `/api/security/settings`，以及修改备用告警通道。
   - 该令牌通过 `POST /api/security/step-up` 验证一次 TOTP 码 / 恢复码或当前登录密码签发，有效期 5 分钟，严格绑定当前登录会话并在登出、确认绑定 2FA、关闭 2FA 或重置恢复码（`POST /api/security/totp/regenerate-recovery`）时立即吊销既有令牌；关闭 2FA 与重置恢复码要求由 TOTP 或恢复码签发的二次校验令牌；登录阶段正确密码加错误 TOTP 复用单挑战尝试计数（连续 3 次失效，防绕过爆破）。
   - 前端提供全局零存储内存令牌客户端与随急停静态打入主包的全局验证弹窗（`web/src/step-up-client.ts`、`web/src/StepUpModal.tsx`、`web/src/step-up-modal.css`）：`web/src/api.ts` 对非 GET `/api/` 写请求自动附带内存有效令牌；命中 `403 step_up_required` 时单飞唤起全局弹窗（并发请求仅弹一窗，即使断网/懒包不可达也可随急停秒开），验证成功后严格保留完全相同的 `method`/`body`/`requestId`/`headers`/`signal` 自动原号重放（单次调用最多重放 1 次，遵守 L229 幂等红线）；用户取消时抛出 `StepUpCancelledError`、弹窗宿主不可用时抛出 `StepUpUnavailableError`，全站前置拒单路径统一释放预派发槽位并保留原 `requestId`；遇 `totp_file_invalid` 或空 `methods` 等 fail-closed 响应直接报错，绝不循环弹窗；收到 `401`、登出或关闭/重置 2FA 时立即清空内存令牌。
   - 只读令牌对 `GET /api/mev/state` 同步脱敏远端 MEV Worker 的 `urlHost` 与 `workerId`（`src/read-redact.ts`），诊断脱敏（`src/redact-diagnostic.ts`）与 `statusNote` 一并清洗平台令牌。
   - 未开启 2FA 时默认平滑放行；可在设置页勾选「未开启 2FA 时也要求登录密码二次校验」（需已配置登录密码，防止无密码环境自锁）。
4. **不可篡改操作审计流水与「操作审计」页（`#/audit`）**：
   - 所有 `/api/*` 写操作（`POST`/`PUT`/`DELETE`/`PATCH`）及登录认证事件自动落盘至 `security-audit.sqlite` 的只追加表 `audit_log`，逐行计算 `prev_hash → entry_hash` SHA-256 哈希链（涵盖 `seq` 与全字段），落库前强制清洗密码、API Key、私钥、Webhook、Token、`otpauth://` 与 URL 凭据。
   - 在「系统」工作区新增「操作审计」（`#/audit`）页面，提供哈希链完整性校验徽章与实时重验、按关键词/动作/结果/时间范围筛选、分页加载及一键导出 CSV/JSON（CSV 自动防公式注入）。
5. **API Key 与热钱包轮换提醒**：
   - 在 `security-audit.sqlite` 仅保存脱敏标签、来源分类、创建/上次轮换时间与轮换周期（默认 API Key 90 天、热钱包 180 天，可配置 7–365 天），绝不存任何私钥或密钥原文。
   - 自动发现 `secrets.json`、数据目录动态钱包/账户文件（仅读 `stat` 元数据）与资产账本连接元数据，支持在设置页一键「标记已轮换」、自定义增删跟踪条目，以及按超期周期去重的飞书提醒。

### 1.2 影响面

- **后端新增模块**：
  - `src/security/types.ts`：HTTP 与服务接线类型契约（供 `src/http.ts`、`src/runtime.ts` 纯类型引用，保持 `test/architecture.test.ts` 零上行依赖）。
  - `src/security/totp.ts`：纯 `node:crypto` RFC 6238 TOTP（HMAC-SHA1，30s 步长，±1 容差，单调时间步防重放）、Base32 编解码、`otpauth://` URI、8 个 scrypt 哈希恢复码、独立 `0o600` 文件 `totp.json`（严格 L207 磁盘身份/符号链接/权限核验，外部删档立即失效）。
  - `src/security/login-throttle.ts`：基于 `security-audit.sqlite` 的持久化登录与二次校验防爆破限速器。
  - `src/security/audit-log.ts`：基于 `security-audit.sqlite` 的只追加 SHA-256 哈希链审计日志、全链路脱敏清洗、`verifyChain()` 篡改检测、多维查询与 CSV/JSON 导出。
  - `src/security/step-up.ts`：高危写路径规范化分级表、会话绑定 5 分钟短时令牌签发/校验/吊销、未开 2FA 时的可选密码二次校验开关。
  - `src/security/key-rotation.ts`：API Key / 热钱包轮换元数据追踪、超期计算与按周期去重飞书提醒。
  - `src/security/http.ts`：全会话专属 `/api/security/*` 接口（只读令牌 403，写操作须 `x-pa-executor: 1`）。
  - `src/service/security-wiring.ts`：统一创建与关闭安全运行时，自动发现非敏感凭据元数据并接入 HTTP 桥接。
- **既有文件最小改动**：
  - `src/http.ts`：接入可选 `security` 桥接（持久化防爆破、2FA 两步登录与 `totp_required` 响应、高危写 step-up 守卫、写操作自动审计、登出吊销 step-up、`/api/security/*` 路由）。
  - `src/runtime.ts`：透传可选 `security` 至 `createExecutorServer`。
  - `src/control/main.ts`：在 `engineHeaders` 白名单放行 `x-pa-stepup-token`，确保分进程控制面正确转发二次校验头。
  - `src/service/main.ts`：启动安全运行时、传入 `runExecutor`、在现有后台循环定时检查轮换提醒、在 `onStopped` 隔离关闭。
  - `src/service/feishu-alerts.ts`：新增 `key-rotation` 系统告警类别，支持页面开关治理。
- **前端新增与登记**：
  - `web/src/security-audit.css`、`web/src/step-up-modal.css`（均为懒加载独立 CSS，`index.css` / `styles.css` / `shell.css` 0 增量，0 内联 `style=`）。
  - `web/src/step-up-client.ts`（仅 JS 内存短期令牌、单飞弹窗协调器、fail-closed 挑战解析与 `StepUpCancelledError`）。
  - `web/src/StepUpModal.tsx`（随 `KillSwitchDialog` 静态打入主包的全局二次校验弹窗，支持 6 位 TOTP/恢复码与登录密码切换、限流倒计时、取消/Esc 关闭与顶层 `<dialog>` 堆叠）。
  - `web/src/security-audit-form.ts`（无 DOM 依赖纯逻辑与格式化/筛选/导出辅助，共享 `step-up-client.ts` 内存令牌）。
  - `web/src/SecuritySettingsPanel.tsx`（嵌入 `web/src/SettingsPage.tsx`，复用共享内存令牌并在开启/关闭/重置恢复码时清空旧令牌）。
  - `web/src/AuditLogPage.tsx`（`#/audit` 懒加载页面）。
  - `web/src/route-parse.ts`、`web/src/workspace-nav.ts`、`web/src/App.tsx`（挂载懒加载 `StepUpModalHost`）、`web/src/TerminalShell.tsx`、`web/src/api.ts`（自动附带内存 `x-pa-stepup-token`、`403 step_up_required` 单飞弹窗原号重放与 `401`/登出清理）。
- **测试与文档**：
  - `test/security-audit.test.ts`、`web/browser/security-audit.test.mjs`、`test/workspace-nav.test.ts`、`test/read-token.test.ts`、`docs/security-audit.md`。

### 1.3 失败模式与回滚方案

- **磁盘凭据异常（L207）**：
  - `totp.json` 被外部删除时，下次任意读写/校验立即感知并清空内存状态，2FA 立即失效，绝不写回旧密钥（含 `confirmSetup`、`regenerateRecoveryCodes`、`verify` 异步 scrypt 完成后的落盘前重验）。
  - `totp.json` 为符号链接、非普通文件、权限宽于 `0600` 或 JSON 损坏时，密码登录、已登录会话的高危写接口（含 `totp/disable` 与 `settings`）及二次校验签发全部 fail-closed 拒绝放行（`403 step_up_required` / `500 totp_file_invalid`）；管理员可通过本机 `access-url` 登录并在服务器核查权限或删档恢复。
  - 未认证的错误 `GET /login?token=...` 请求同样受持久化防爆破限速保护，锁定后直接返回 `429` 且不再追加审计日志，防止审计表被外部洪泛；有效 `access-url` 始终可解除锁定。
- **审计/限速库不可写**：
  - `security-audit.sqlite` 打开启用 `WAL`、`synchronous=FULL`、`busy_timeout=5000`、`journal_size_limit=4194304`。写入失败时记录错误日志，不静默伪造哈希链。
- **不锁死现有部署**：
  - 升级后未主动绑定 2FA 时，单密码与 `access-url` 登录、全部现有写操作与测试保持 100% 兼容。
  - 若丢失验证器，可用 8 个一次性恢复码之一登录，或使用服务器数据目录 `access-url` 登录并删除 `totp.json` 立即解除 2FA。
- **回滚步骤**：
  - 按既有升级流程切回 **`v0.310.0`**。
  - 无需修改 `config.json` 或回迁 `executor-live.sqlite`；数据目录遗留的 `totp.json` 与 `security-audit.sqlite` 不会被旧版本读取，也可按需手工归档或删除。

### 1.4 本次不做（明确边界）

- 不修改 `deploy/` 安装脚本、`systemd` 单元或 root 提权助手。
- 不实现浏览器内联二维码第三方库渲染（页面展示 Base32 手动录入密钥、标准 `otpauth://` URI 与一键复制，零外部依赖、满足严格生产 CSP）。
- 业务页无需逐个改造高危操作弹窗：已通过 `web/src/api.ts` + `web/src/step-up-client.ts` + 懒加载 `web/src/StepUpModal.tsx` 实现全局前端 Step-Up 弹窗与保留原 `method`/`body`/`requestId`/`headers`/`signal` 的原号重放闭环（含 `#/overview` 一键急停 `POST /api/risk/kill-switch`、平台 L205 配额写入 `POST /api/risk/l205/quotas` 及全部高危写入口；令牌仅存 JS 内存，严禁落盘，取消保留原 `requestId`，`totp_file_invalid` 与空 `methods` 严格 fail-closed 不弹窗循环）。
- 不向只读令牌（MCP）开放任何 `/api/security/*` 接口（只读令牌访问一律 `403`）。

---

## 2. 数据结构与接口契约

### 2.1 文件与独立库

- `<dataDir>/totp.json`（`0o600`，原子写入 `.tmp + fsync + rename`）：
  - 字段：`version: 1`、`enabled: true`、`secretBase32`、`issuer`、`accountName`、`createdAt`、`enabledAt`、`lastAcceptedStep`、`recoveryCodes: [{ id, hash, usedAt }]`（仅存 scrypt 哈希）。
- `<dataDir>/security-audit.sqlite`（`0o600`，`WAL` + `journal_size_limit=4194304`）：
  - `login_throttle(bucket, failures, locked_until, last_failure, updated_at)`
  - `audit_log(seq, ts, session_id_hash, ip, method, path, action, target, summary_redacted, outcome, status_code, prev_hash, entry_hash)`
  - `security_settings(key, value, updated_at)`
  - `key_rotation_records(id, kind, label, source, created_at, last_rotated_at, cycle_days, last_reminded_at, last_reminded_cycle, note, updated_at)`

### 2.2 哈希链算法

每条审计记录在 `BEGIN IMMEDIATE` 事务中递增 `seq`（从 `1` 起连续无断号），令首条 `prev_hash = '0'.repeat(64)`，其余 `prev_hash` 等于前一条 `entry_hash`：

```text
entry_hash = SHA-256(JSON.stringify([
  seq, ts, sessionIdHash, ip, method, path,
  action, target, summaryRedacted, outcome, statusCode, prevHash
]))
```

`verifyChain()` 顺序遍历全表，校验：首行 `seq === 1` 且 `prev_hash === GENESIS_HASH`、后续每行 `seq === prevSeq + 1`、`prev_hash === prevEntryHash`、重算 `entry_hash` 完全匹配。任意行篡改、删行或乱序都会被精确指出 `brokenAtSeq` 与原因。

### 2.3 HTTP 接口（全会话专属，只读令牌 403）

| 方法与路径 | 说明 | 写校验 |
| --- | --- | --- |
| `GET /api/security/status` | 2FA、二次校验策略、持久限速、审计链头与密钥轮换总览 | 会话 |
| `POST /api/security/totp/setup` | 生成 10 分钟有效的待绑定 TOTP 密钥与 `otpauth://` URI（仅内存） | `x-pa-executor: 1`（已激活二次校验时须带 `x-pa-stepup-token`） |
| `POST /api/security/totp/confirm` | 校验首个 6 位 TOTP 码、落盘 `totp.json`、吊销旧 Step-Up 令牌并一次性返回 8 个恢复码 | `x-pa-executor: 1`（已激活二次校验时须带 `x-pa-stepup-token`） |
| `POST /api/security/totp/disable` | 关闭 2FA 并删除 `totp.json` | `x-pa-executor: 1` + TOTP/恢复码 `x-pa-stepup-token` |
| `POST /api/security/totp/regenerate-recovery` | 重置 8 个一次性恢复码并立即吊销既有 Step-Up 令牌 | `x-pa-executor: 1` + TOTP/恢复码 `x-pa-stepup-token` |
| `POST /api/security/step-up` | 校验 TOTP/恢复码或登录密码，签发 5 分钟会话绑定令牌 | `x-pa-executor: 1` + 持久化限速 |
| `POST /api/security/settings` | 开关未启用 2FA 时的密码二次校验策略 | `x-pa-executor: 1`（已激活二次校验时须带 `x-pa-stepup-token`） |
| `GET /api/security/key-rotation` | 密钥与热钱包轮换元数据与超期提醒列表 | 会话 |
| `POST /api/security/key-rotation/mark-rotated` | 标记条目已轮换并重置本周期提醒状态 | `x-pa-executor: 1` |
| `POST /api/security/key-rotation/register` | 手工登记脱敏密钥/热钱包追踪条目 | `x-pa-executor: 1` |
| `POST /api/security/key-rotation/remove` | 移除手工登记的追踪条目 | `x-pa-executor: 1` |
| `POST /api/security/key-rotation/defaults` | 修改默认轮换周期（API Key / 热钱包，7–365 天） | `x-pa-executor: 1` |
| `GET /api/security/audit` | 按 `action`/`outcome`/`q`/`from`/`to`/`before`/`limit` 查询审计流水及完整性摘要 | 会话 |
| `POST /api/security/audit/verify` | 立即全量复验哈希链完整性 | `x-pa-executor: 1` |
| `GET /api/security/audit/export` | 按筛选条件导出 CSV/JSON 载荷（含公式注入中和） | 会话 |
