# Wave 2：安全加固（2FA、持久化防爆破、高危二次校验、哈希链审计与密钥轮换）

2026-12-18，R3。回滚基线：**`v0.310.0`**（主工作树开工前按 `AGENTS.md` 快进对齐最新 `origin/main` `0e43e22c` / `v0.310.0`；原计划集成基线为 `v0.309.0` / `e5d82e13`，研发分叉基线为 `v0.307.1` / `25015fe5`）。零改动主库 `executor-live.sqlite` 与 `config.json`，未启用 2FA 时 100% 保留原有单密码与 `access-url` 登录体验；回退至 `v0.310.0` 后旧版忽略新增的 `totp.json` 与 `security-audit.sqlite`，无需任何迁移或手工清理。详见 [docs/security-audit.md](../security-audit.md)。

## 范围与方法

- 独立只读审查：由 `w2-verifier-sec` 按 `docs/code-review.md` D1–D7、`docs/frontend.md` 第 7 条及 `LESSONS.md`（L207）对研发分支 `swarm-w2-sec-audit-9a1ecaa4` 进行两轮审查——首轮深审 `25015fe5..3da80582`（`R1_SHA=3da80582`，#55），增量复审 `3da80582..06d428d8`（`FIX1_SHA=06d428d8`，#64 → #66 批准）。
- 主工作树合入：在最新 `origin/main`（`0e43e22c` / `v0.310.0`）上零冲突 cherry-pick 至 `681a8dcc`（首版）与 `fe6ca20c`（R3 修复），随后与同批 `w2-obs-logs` 在主工作树完成联合回归（共用文件 `src/http.ts`、`src/control/main.ts`、`src/service/main.ts` 双方逻辑完整共存）。
- 实际改动文件（`git diff --name-only 0e43e22c..fe6ca20c`，共 30 个）：
  - 新增（16 个）：`docs/security-audit.md`、`src/security/{audit-log,db,http,key-rotation,login-throttle,step-up,totp,types}.ts`、`src/service/security-wiring.ts`、`test/security-audit.test.ts`、`web/browser/security-audit.test.mjs`、`web/src/{AuditLogPage,SecuritySettingsPanel}.tsx`、`web/src/security-audit-form.ts`、`web/src/security-audit.css`
  - 修改（14 个）：`src/{http,runtime}.ts`、`src/control/main.ts`、`src/service/{feishu-alerts,main}.ts`、`test/{read-token,workspace-nav}.test.ts`、`web/browser/sidebar.test.mjs`、`web/src/{App,SettingsPage,TerminalShell}.tsx`、`web/src/{api,route-parse,workspace-nav}.ts`

## 首审发现与增量闭环（#55 -> #64 -> #66）

| 等级与编号 | 触发与影响 | 修复与失败路径验证（`3da80582..06d428d8` / `fe6ca20c`） |
| --- | --- | --- |
| P0-1 | `src/security/totp.ts` 在 `regenerateRecoveryCodes()` 与 `confirmSetup()` 异步 scrypt（`buildRecoveryEntries()`）后直接 `writeAtomic` 未再次 `syncFromDisk()`，异步窗口内若外部删档（L207）或并发 `disable()` 会复活已吊销 `totp.json` 或写坏 JSON 导致登录 503 锁死 | `confirmSetup`、`verify`、`regenerateRecoveryCodes` 均改为异步前快照，异步 scrypt 后落盘前同步重跑 `syncFromDisk()` 并重验 `loadError`/`enabled`/会话与密钥一致性，异常或删档返回 409/500 绝不写回；`test/security-audit.test.ts` 补齐 6 种异步竞态与外部删档失败路径回归 |
| P0-2 | `src/security/step-up.ts` 在已开 2FA 且 `totp.json` 损坏/改宽权限/变符号链接导致 `totp.loadError() !== null` 时，`isActive()` 返回 `false`，已登录会话绕过高危二次校验（fail-open，甚至可直接调 `totp/disable` 删档关 2FA） | `totp.loadError() !== null` 时 `isActive()`/`status().active` 恒为 `true`，`checkWrite()` 立即 fail-closed 拦截所有高危写接口（含 `totp/disable` 与 `settings`，即使携带旧有效令牌仍 403），`setRequireWithout2fa()` 与 `issue()` 亦拒返 `500 totp_file_invalid`；同步 `docs/security-audit.md` 并补 HTTP 集成回归 |
| P0-3 | `src/security/step-up.ts` 高危写路由表与真实生产路由存在三组遗漏/错配（资产账本钱包/凭据、Var/Lighter DEX `commands/v1/*` 与直连强平启停、原油规则切实盘） | 对齐 `src/asset/http.ts`（`connections/delete`、`aster-accounts/{add,edit,delete}`、`evm-wallets/{key,key/delete,add,edit,delete}`）、`src/dex/trade-commands.ts`（全部 `commands/v1/*` 及兼容直连高危操作）与 `src/oil/module-http.ts`（`/api/oil/rules/<uuid>/(live\|start\|enable)`）并清理虚假旧路径；补齐含 `/api/trade-requests/v1/write/*` 与负向非误匹配断言 |
| P1-1 | `src/security/audit-log.ts` `verifyChain()` 经 `mapAuditRow()` 将非法 `outcome` 静默归一为 `'error'` 致外部篡改漏检；`SENSITIVE_KV_RE` 未覆盖 JSON 引号键与 `secretBase32` | `verifyChain()` 直接校验原始 `outcome ∈ {'ok','denied','error'}` 并基于原始列值重算 SHA-256；`SENSITIVE_KV_RE` 扩展覆盖可选引号键、JSON 数组及 `secretBase32`/`totpSecret`/`totpCode`/`step_up_token`；补齐篡改检出与脱敏回归单测 |
| P2-1 | `GET /api/security/status` 15 秒轮询与分页查询每次同步全表 `verifyChain()`，且与 `/api/security/key-rotation` 重复扫描 `asset.sqlite` | `audit-log.ts` 新增 `cachedChainStatus(30_000)` 保留上次全量核验时间戳防止持续写入无限延后 30s 复验（`POST /api/security/audit/verify` 与导出保持实时全量核验）；`key-rotation.ts` 增加 10s 发现 TTL（`markRotated`/`dueReminders` 强制刷新） |
| P2-2 | 未认证错误 `GET /login?token=<wrong>` 无限速直接写审计链，存在审计表洪泛风险 | `src/http.ts` 对错 `access-url` 先查 `loginWaitMs(key)`，锁定期间直接 429 不再追加审计行，失败计入持久化限速，有效 `access-url` 仍立即解锁 |

二轮增量复审确认 P0=0、P1=0、P2=0（#66）。

## 已运行

- **独立复审实测（`swarm-w2-sec-audit-9a1ecaa4` / `06d428d8`，#66）**：
  - `pnpm check`：0 报错；`pnpm run lint:ts`：生产 1127 / 测试 506，0 违规（`as unknown as` 114/114，遗留 `any` 2/2）；`pnpm build:web`：通过（`index.css` 51.21 kB，0 增量）。
  - `node --test test/security-audit.test.ts test/architecture.test.ts test/read-token.test.ts test/workspace-nav.test.ts test/feishu-alerts.test.ts test/http.test.ts test/control-update.test.ts`：102/102 通过（2 项非 Windows/旧版源码跳过；`security-audit.test.ts` 15/15 全绿）。
  - `TP_WEB_TEST_DIST=web/dist node --test web/browser/security-audit.test.mjs web/browser/session.test.mjs web/browser/sidebar.test.mjs`：11/11 通过（1280/390 双视口 0 溢出、0 内联 `style=`、0 CSP 报错，已目视核验双截图）。
- **主工作树联合合入后回归（`0e43e22c..f5a70eed`，含 `w2-sec-audit` + `w2-obs-logs`）**：
  - `pnpm check`：0 报错（退出码 0）。
  - `pnpm run lint:ts`：通过（生产文件 1135 个、测试文件 510 个，0 违规，`as unknown as` 114/114，遗留 `any` 2/2，耗时 2225 ms）。
  - `pnpm build:web`：通过（2342 modules，524 ms；`security-audit-form` 独立懒加载 CSS 10.05 kB）。
  - 13 套联合单测（`security-audit` / `metrics-and-logs` / `architecture` / `logs` / `read-token` / `read-token-runtime` / `http` / `control-transport` / `control-update` / `execution-socket` / `workspace-nav` / `lint-ts` / `executor-modules`）：156 通过 / 0 失败 / 3 跳过（1 项 Linux 专属文件属主权限、2 项缺 `v0.166.2` 旧版源码，耗时 25.43 s）。
  - 5 套联合浏览器验收（`$env:TP_WEB_TEST_DIST='web/dist'; node --test --test-timeout=90000 web/browser/security-audit.test.mjs web/browser/observability-logs.test.mjs web/browser/session.test.mjs web/browser/sidebar.test.mjs web/browser/loading.test.mjs`）：16/16 通过（0 失败、0 跳过，耗时 14.09 s，1280/390 双视口与首屏预算通过）。

## 未运行

- Linux POSIX `0600` 文件属主/权限与符号链接实测、真实多进程 `systemd` 运行态与完整 GitHub Actions Linux CI（当前为 Windows PowerShell 5.1 本机环境，待推送主线后由 Linux CI 覆盖）。
