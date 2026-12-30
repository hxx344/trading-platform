# 安全加固：TOTP 2FA、持久化防爆破、高危二次校验、不可篡改审计与密钥轮换

## 24 小时持久交易模式、覆盖调杠杆与策略参数及顶栏锁定（2026-12-30，R3）

[独立审查与验证记录](reviews/2026-12-30-trading-mode-24h.md)

- **用户可见行为**：
  - 交易模式有效期延长至 **24 小时**，取消 30 分钟无操作自动锁定，授权摘要持久化至独立安全库 `security-audit.sqlite` 的 `trading_grants` 表；服务正常升级或重启、浏览器刷新后在剩余 24 小时内继续有效，使用不续期。
  - 交易模式（以及主动取消勾选后的 5 分钟本页内存 `trade` 令牌）统一覆盖 **日常交易 + 调杠杆 + 策略参数修改**，取消原有冗余的「同时验证交易、调杠杆和改策略」双复选框与三令牌机制：
    - 纳入 `trade` 范围（直连与 `/api/trade-requests/v1/write/*` 规范路径一致）：既有全部日常交易写操作、`/api/crossex/leverage`（精确路径）、`/api/crossex/control` 的 `pause`/`stop`/`resume`/`resume-hedge`/`edit-plan`、`/api/crossex/rebalance-config`、`/api/native-spread/rule-preview` 与 `/api/native-spread/rule-control`、`/api/oil/rules/:id/update`、`/api/exdiv-arb/{settings,auto-rules,koru-rebalance/config,bitget-koru/config}`（Bitget 四腿派息条款仍受后端版本与核实强门禁保护）、`/api/apyx/exec/config`、`/api/varlighter/` 7 组策略配置（直连与 `commands/v1/*` 14 条路径）以及 `/api/options/auto-open`。
    - 严格排除在交易模式之外、继续独立验证：凭据/钱包/金库/RPC/安全策略/备用告警通道、`disable`/`regenerate`（60 秒单次且仅 TOTP/恢复码）、系统更新（独立 24 小时 `_update` Cookie）、L205 配额与当日亏损熔断及杠杆未决核清（`risk` 30 分钟）、`/api/crossex/control` 其余人工核清/交接/冲突动作与未知动作、`/api/crossex/portfolio`（含全户配额与人工交接平仓）、`/api/apyx/flash-loop/config`（含 RPC 与 Builder 端点）、`/api/mev/settings`（含 Builder 与提交模式）、`/api/mev/tokens`（链上 ERC-20 执行白名单）、熔断基线重置及全部删除/人工核清/交接入口。
  - 弹窗交互简化：命中 `trade` 范围时默认勾选「开启交易模式（24 小时）」，非 `trade` 范围不展示也不勾选；仅在浏览器 `localStorage`（`tp:stepup-method:v1`）保存非敏感的校验方式偏好（`totp` / `password`），遇到仅允许 TOTP 的操作时严格遵守服务端 `methods` 限制且不覆盖已存偏好。
  - 顶栏直观显示交易模式状态与剩余时长，并支持一键退出锁定（桌面端显示状态与锁定按钮，移动端开启态显示紧凑锁定胶囊、未开启态保持简洁），开启、退出或跨标签变更时即时同步，无高频后台轮询。
- **影响面与待改文件**：
  - 后端：`src/security/types.ts`、`src/security/update-grants.ts`（抽象持久化授权表引擎，共用支撑 `update_grants` 与 `trading_grants`）、`src/security/step-up-scope.ts`、`src/security/step-up.ts`、`src/security/http.ts`、`src/security/write-route-policy.ts`、`src/service/security-wiring.ts`（将登录密码指纹并入共享因子代次）、`src/module-routes.ts`、`src/http.ts`（`_trade` Cookie 携带 `Max-Age=86400`，`/api/shell` 会话响应新增 `security: true` 门控）、`src/shell-view.ts`。
  - 前端：移除 `web/src/shared/trading-activity.ts`，新增 `web/src/shared/trading-mode-state.ts` 与 `web/src/shared/TradingModeTopbar.tsx`；更新 `web/src/shared/step-up-client.ts`、`web/src/api.ts`、`web/src/shared/StepUpModal.tsx`、`web/src/TerminalShell.tsx`、`web/src/shell.css`、`web/src/App.tsx`、`web/src/settings/SecuritySettingsPanel.tsx`、`web/src/settings/security-audit-form.ts`。
  - 测试与文档：`test/security-audit.test.ts`、`test/native-rule-control.test.ts`、`test/exdiv-bitget-koru-wiring.test.ts`、`test/control-transport.test.ts`、`web/test/api.test.mjs`、`web/browser/security-audit.test.mjs`、`docs/security-audit.md`、`docs/module-index.md`、`docs/frontend.md`。
- **失败路径与回滚版本**：
  - `trading_grants` 仅存单向 SHA-256 摘要（绝不落盘明文证明或会话值），使用墙钟与单调时钟双校验防系统校时延期；写入失败返回 `503 trading_grant_failed` 且不发 Cookie；跨会话、缺/错 `_trade` Cookie、更换 User-Agent 立即拒绝并撤权（不影响独立 `_update` 授权）；在途异步验证遇登出/退出/策略变更抛 `step_up_revoked`；修改登录密码、2FA 绑定/关闭、重置恢复码、外部删改/损坏 `totp.json` 或切换 `requireWithout2fa` 均推进共享因子代次，即使旧表行删除失败也在本进程与重启后 fail-closed 拒绝。
  - 无 `config.json` 或业务状态库迁移；核清在途操作后可直接无损回滚至已核实正式版 **`v0.429.2`**（亦兼容 `v0.429.1`；旧版忽略 `trading_grants` 表，自动恢复原 6 小时内存交易模式）。
- **范围外事项**：
  - 不改动登录会话 30 天 / 7 天规则、2FA 绑定与恢复码算法、防爆破限速算法、只读令牌权限边界、交易业务确认与实盘风控、部署脚本及服务器升级方式；不向任何客户端存储写入凭据、令牌或浏览器证明。

## 到期后重新打开登录页（2026-12-30，R3）

- **用户可见行为**　重新打开或刷新首页时，已失效且设有密码的浏览器直接收到完整的登录表单，不依赖交易页面的脚本、样式或轮询。若会话在首页获准后、入口资源下载前失效，首屏仍有可用的「重新登录」链接。
- **范围**　`src/http.ts`、`src/http-public.ts` 与 `src/control/main.ts` 复用同一 Host 规则和 `src/login-page.ts` 表单。`src/login-password.ts` 和表单从 `src/login-limits.ts` 读取相同的长度限制。`web/index.html` 增加启动提示。控制面、私有套接字和会话浏览器测试覆盖登录与拒绝路径。
- **控制面**　本机每 10 秒的就绪检查确认执行器版本、监听地址、端口匹配且已设密码后，控制面最多 30 秒内可直接返回无凭据的密码表单。仅适用于无本端口会话 Cookie、无 Authorization 的首页 HTML 导航。只保留展示标记的时限和检查顺序，内网响应头不对外转发，公开就绪响应仍仅含 `ready`。密码配置刚变更时，下一次检查前可能仍显示原表单，提交结果只取决于执行器的当前配置。
- **失败与回退**　仍带会话、未确认已设密码、就绪信息失效或版本变化时走执行器原检查。执行器拒绝会话时，私有连接仍答 401。公开入口对请求 HTML 的浏览器返回 200 密码表单，防止中间层用错误页替换表单。普通程序请求、API 和资源失权仍返回 401。没有密码时继续提示使用登录链接。执行器不可用时不能建立会话。回滚到 [v0.424.1](https://github.com/hxx344/trading-platform/releases/tag/v0.424.1)，无需迁移。
- **不变项**　Host、访问链接、密码提交、限速、两步验证、只读令牌和会话签发、过期、注销、持久化规则均保留。控制面不能判定某个会话有效，不能向未登录用户提供应用和数据。不自动刷新已打开的交易页或重放操作。

## 交易、杠杆与策略参数一起验证（2026-12-28，R3）

[独立审查与验证记录](reviews/2026-12-28-trading-setup.md)

- 在日常交易、CrossEx 调杠杆或支持的策略编辑弹窗中，可主动勾选「同时验证交易、调杠杆和改策略」。只输入一次动态码、恢复码或登录密码。未勾选沿用单项校验。只继续当前已确认的请求，后续操作仍须各自确认。同一页面内交易和策略各 5 分钟，杠杆 30 分钟，使用不续期。另选交易模式才会按原规则开启最长 6 小时的日常交易授权，刷新后杠杆和策略仍需重验。
- `src/security/step-up-scope.ts` 按规范路径和动作限定范围，`src/security/http.ts`、`step-up.ts`、`types.ts` 处理一次验证与分开签发。`web/src/api.ts`、`shared/step-up-client.ts`、`shared/StepUpModal.tsx`、`shared/step-up-modal.css`、`settings/SecuritySettingsPanel.tsx` 负责按需选择、提示和页内复用。补充 `test/security-audit.test.ts`、`web/test/api.test.mjs` 与 `web/browser/` 下的 `security-audit.test.mjs`、`crossex-fixture.mjs` 双视口替身验收。
- 仅交易沿用已有 `trade` 范围。杠杆只含 `/api/crossex/leverage`。策略只含 CrossEx 暂停计划的 `edit-plan`、原油已有规则的 `update`、Bitget 四腿参数（含派息条款，仍须先保存再勾选核实并确认）和 Apyx 接针参数。直连与已注册的编号接口按同一规范路径分级，原油规则更新只走直连。
- 组合校验不发通用 `standard` 或 `risk` 令牌。配额、杠杆结果核清、人工交接、自动授权、账户或 RPC 设置、凭据、钱包、金库、安全策略和更新均保持原校验。不勾选时，单独验证策略沿用原 `standard` 档，5 分钟内同页管理凭据、钱包和金库也可复用。弹窗明确提示两种范围。不改业务确认、实盘风控、登录、只读限制和限流。
- 失败、取消、响应不完整或授权被撤销时不派发业务请求。跨会话、错用途和到期令牌均拒绝，原请求按原编号最多重放一次。短时令牌只存页面内存，服务端只存摘要。无库表或配置迁移，核清在途操作后可回滚到已核实的正式版 `v0.396.0`。

## 审计链去噪与增量水位核验、二次校验会话/全局限速及控制面预检审计校准（2026-12-27，R3）

- **用户可见行为**：
  - 只读展示/查询与下单前试算预览类 `POST`（`isDisplayRead`、`EXEMPT_WRITE_ROUTES` 中的 `readonly_query` 与 `readonly_preview`）、交易模式无状态活动心跳（`POST /api/security/trading-mode/activity`）以及关注标的未发生变更的周期续期（`POST /api/var-screener/watch`）不再写入 `security-audit.sqlite`，消除只读轮询伪写记录淹没 `#/audit` 流水与 `synchronous=FULL` 同步刷盘抖动；关注标的列表实际变更或失败响应、以及全部真实配置/交易/鉴权/安全策略写操作照常完整入链。
  - 拆分部署（`control` + `executor`）下执行面对 `POST /api/update/apply` 的 `204` 内部授权预检在审计流水中记为 `system.update_authorize`，不再误记为更新已应用的 `system.update_apply`；未携带 `Sec-Fetch-Site` 头的同源 `https://<host>` 密码登录请求正常放行。
  - 状态轮询（`GET /api/security/status`）与审计列表查询（`GET /api/security/audit`）基于已验证锚点水位做增量链校验并在过期时有界分段复核历史记录；手动触发「全量校验」（`POST /api/security/audit/verify`）与导出（`GET /api/security/audit/export`）保持从 `#1` 起全表逐行复验。
  - 二次校验（`POST /api/security/step-up`）失败计数同时写入来源地址桶、会话摘要桶（`stepup-sid:<sha256>`）与全局退避桶（`__stepup_global__`），同一会话切换来源 IP 连续失败同样触发 `429` 退避锁定；密钥轮换后台到期巡检降频至 60 秒并按 `asset.sqlite`（含 `-wal`）元数据指纹复用连接发现缓存。
- **影响面与待改文件**：
  - `src/http.ts`：排除只读查询/预览与无状态续期心跳的写审计拦截、跟踪 `var-screener/watch` 关注列表变更、区分控制面 `204` 更新预检审计动作 `system.update_authorize`、`sameOrigin` 补齐 `https://${host}` 同源校验。
  - `src/security/audit-log.ts`：引入已验证锚点水位增量校验与有界历史分段复核，`query()` 复用增量校验，`verifyChain()` 与 `exportEntries()` 保持 `#1` 全量核验。
  - `src/security/login-throttle.ts`、`src/service/security-wiring.ts`：`stepUpFailed`/`stepUpWaitMs`/`stepUpSucceeded` 纳入会话摘要桶与全局退避桶；`discoverAssetConnectionMetadata` 按 `asset.sqlite` 及 `-wal` 的 `dev:ino:mtimeMs:size` 缓存元数据。
  - `src/security/key-rotation.ts`、`src/service/runtime-assembly.ts`：`dueReminders()` 改用 `refreshDiscovery(false)` 复用发现 TTL，后台轮换提醒巡检周期调整为 60 秒。
  - `test/security-audit.test.ts`、`test/http.test.ts`、`test/control-update.test.ts`、`docs/security-audit.md`：补齐失败路径与契约一致性回归测试及文档记录。
- **失败路径与回滚版本**：
  - 增量水位校验一旦发现链头回退、总行数与尾序号不一致、锚点行缺失/哈希失配或历史分段哈希断裂，立即清空锚点并回退全量校验定位精确 `brokenAtSeq`；`login_throttle` 仅落盘会话 ID 的单向 SHA-256 摘要，绝不落盘会话原文；`asset.sqlite` 缺失、权限异常或为符号链接时保持空列表安全回退。
  - 无 `config.json`、`secrets.json` 或 SQLite 表结构破坏性变更，核清在途操作后可直接无损回滚至已发布正式版 **`v0.392.1`**（亦兼容回滚至 **`v0.391.2`**）。
- **范围外事项**：
  - 不修改 2FA 绑定/恢复码算法、高危写路由二次校验分级矩阵（`src/security/step-up.ts`、`src/security/write-route-policy.ts`）、只读令牌白名单或任何实盘交易下单与风控逻辑。

## 生产写路由二次校验全覆盖清单与策略补齐（2026-12-25，R3）

- **用户可见行为**：
  - 未开启 2FA 且未开启「未开 2FA 要求密码二次校验」时，全部现有写操作保持平滑放行，不锁死既有部署。
  - 开启 2FA 或密码二次校验后，补齐遗漏的实盘控制、策略配置、人工核清与告警/日报通道写入口保护，原路径与 `/api/trade-requests/v1/write/*` 版本化路径保持一致：
    - 纳入日常交易控制（`trade` 范围，可沿用交易模式或 5 分钟交易令牌）：`POST /api/native-spread/stop`、`POST /api/oil/rules/:id/disable`、`POST /api/options/tasks/:id/stop`、`POST /api/options/rfq`、`POST /api/options/rfq/cancel`、`POST /api/apyx/{exec,flash-loop}/{pause,stop}`。
    - 纳入人工核清/强放、熔断基线重置、规则/事件修改与删除、以及告警/日报通道管控（`standard` 范围，保留 5 分钟短时校验，不放宽到交易模式）：`POST /api/jobs/:id/acknowledge`、`POST /api/native-spread/manual-position`、`POST /api/oil/rules/:id/{update,reset,delete}`、`POST /api/exdiv-arb/positions/:id/{reconcile,dismiss,sync-remote}`、`POST /api/exdiv-arb/events`、`POST /api/exdiv-arb/events/:id/delete`、`POST /api/exdiv-arb/auto-rules/:id/delete`、`POST /api/apyx/{exec,flash-loop}/positions/:id/dismiss`、`POST /api/apyx/flash-loop/reset-reverts`、`POST /api/apyx/reset-vault-rate-peak`、`POST /api/apyx/exec/reset-supply-baseline`、`POST /api/varlighter/{live,scalp}/dismiss` 及 `commands/v1/{live,scalp}-dismiss`、`POST /api/varlighter/order-bench/{reconcile,settle}` 及 `commands/v1/order-bench-{reconcile,settle}`、`POST /api/feishu-alerts`、`POST /api/feishu-alerts/policy`、`POST /api/daily-report/robot{,/remove}`。
  - 明确低危或防自锁写入口（只读预览/查询/刷新、纯观察模式与模拟盘、登出与吊销只读令牌、仅取消待执行自动续跑、CrossEx 未送达原号封存、监控启停与非 P0 阻断测试推送、个人财务记账、底栏设置等）全部显式登记到结构化豁免清单，不误阻 `GET/HEAD/OPTIONS` 及只读与合规豁免工作流。
- **影响面与待改文件**：
  - `src/security/step-up.ts`：补齐上述高危写路由分类规则、规范化路径点段解析、导出可审计规则清单供死条目检查。
  - `src/security/step-up-scope.ts`：同步新增日常交易控制路由到 `trade` 范围（人工核清/熔断基线/规则与事件变更/告警策略/日报机器人保持 `standard`）。
  - `src/security/write-route-policy.ts`（新）：结构化显式豁免清单 `EXEMPT_WRITE_ROUTES` 与可执行全覆盖审计函数 `auditWriteRoutePolicy()`（校验未分类、规则冲突、版本化路径一致、豁免与高危死条目）。
  - `src/dex/host.ts`、`src/monitor/http.ts`：仅导出只读写路径表（`DEX_PAGE_WRITE_PATHS`、`MONITOR_WRITE_ROUTES`），不改变运行时路由行为。
  - `test/security-audit.test.ts`：新增离线可执行全覆盖契约测试（提取真实生产注册路由表、版本化路径、AST 与回退静态核对）、独立期望矩阵、反例检验与真实 HTTP 拒绝/放行集成测试。
  - `docs/security-audit.md`：记录本次 R3 对齐与策略边界。
- **失败路径与回滚版本**：
  - 启用二次校验后，未携带有效对应范围令牌/Cookie 的高危写请求在进入业务处理器前统一返回 `403 step_up_required`（业务保存/下单/撤单调用为 0），前端 `web/src/api.ts` 自动拉起全局二次校验弹窗并沿用原 `requestId` 重放一次；安全因子文件异常继续 fail-closed。
  - 新增任何未分类的写路由、遗留已删路由的死规则或版本化映射不一致时，`test/security-audit.test.ts` 立即失败阻断合并。
  - 无数据库结构或配置文件变更；核清在途操作后可直接无损回滚到已发布正式版 **`v0.382.0`**。
- **范围外事项**：
  - 不修改 `deploy/`、`src/options/`、`src/apyx/`、`src/http.ts`、`web/`、`scripts/test.ts`、`package.json` 与 `docs/module-index.md`。
  - 不变更登录有效期、未开启二次校验时的平滑兼容策略、2FA 绑定/恢复码算法、只读令牌白名单或交易业务逻辑。

## 系统版本更新与服务重启（2026-12-24，R3）

- 用户确认版本时显示「系统版本更新与服务重启」。启用二次校验后，应用更新单独验证一次，同一浏览器和登录会话自验证起 24 小时内有效。刷新、正常升级重启仍有效，使用不续期。每次都需手动确认目标版本。
- 范围覆盖 `src/security/` 的分类、签发、因子状态与吊销，`src/http.ts`、`src/module-routes.ts` 的专属 Cookie 和 `src/service/security-wiring.ts` 的关闭流程，以及更新确认区、二次校验弹窗、安全设置和相关测试。安全库新增独立表，仅保留授权摘要及时间。更新证明只通过 HttpOnly、SameSite=Strict Cookie 发送至更新申请路径。
- 无有效证明、到期、登录会话变化、主动撤销或验证策略与因子变化时重新校验。配置异常、授权保存失败或用户取消时不派发更新。核清在途更新后可回滚到已核实正式版 v0.369.1，旧版忽略新增表，恢复凭据类 5 分钟校验。
- 绑定或关闭两步验证、重置恢复码时，服务先在安全库更新授权标记。标记写入失败就保留原验证方式。标记更新后，即使因子文件保存失败也需重新验证系统更新。已生效的变更不因清理旧记录失败而中断，新恢复码仍只展示一次。详见[审查与验证记录](reviews/2026-12-24-update-auth.md)。
- 检查更新、登录期限、未启用二次验证的行为、交易模式、凭据和其他操作的验证范围与时长不变。不改安装器、签名核验、组件重启规则和交易逻辑。

## 分级二次校验与交易模式（2026-12-23，R3）

[独立审查与验证记录](reviews/2026-12-23-trading-mode.md)

- 用户在高危交易弹窗或设置页主动开启交易模式并完成验证。同一登录会话、同一浏览器可刷新页面继续交易，最长 6 小时，连续 30 分钟无人工操作即锁定。行情轮询与刷新不续期。杠杆及配额另验 30 分钟，凭据、钱包、金库等保留 5 分钟，关闭两步验证与重置恢复码每次单独核验动态码或恢复码。未开启交易模式的交易仍按 5 分钟验证。
- 影响范围为 `src/security/` 的权限分类、签发和吊销、`src/http.ts`、`src/module-routes.ts` 与控制面请求转发，以及 `web/src/` 的请求层、全局校验弹窗、人工活动与设置面板。短时令牌仅驻留页面内存。交易模式单独使用 HttpOnly、SameSite=Strict 的浏览器会话 Cookie，服务端只在内存保留摘要、登录会话和浏览器特征，浏览器特征不能单独授权。
- 授权缺失、超时、设备不符或撤销时重新验证，安全配置异常拒绝高危写入。退出模式、登出、更换登录会话、修改验证策略或服务重启均不保留交易模式。失败时不自动派单，验证成功仍沿用原请求编号。无数据库迁移，核清在途操作后可回滚至已发布的 v0.362.0，回滚后按旧策略重新验证。
- 范围外包括登录有效期、未启用二次校验时的兼容策略、交易业务确认、实盘风控、自动任务授权、服务器部署和只读令牌权限。本次只对已纳入二次校验的写入口分级。
- 复核分级时同步检查共享控制入口、系统校时和多标签活动。CrossEx 控制中仅暂停、停止、继续和继续补对冲属于日常控制，计划编辑、冲突交接、人工结清等保留短时校验。服务端按系统时间与单调时钟中较早的截止时间锁定。每次开启交易模式更新上报标记，避免旧响应停止新一轮活动上报。

## 初版安全加固（历史基线）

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
   - 开启 2FA 后，后端按规范路径核验对应范围的授权，直连和 `/api/trade-requests/v1/write/*` 入口一致。以下为受保护的操作。
     - **实盘开平与配置（`live_start`）**：开实盘/确认实盘下单含 `/api/exdiv-arb/auto-rules`、`/api/exdiv-arb/koru-rebalance/config` 与 `/api/exdiv-arb/settings`，实盘配置含 `POST /api/apyx/exec/config`、`POST /api/apyx/flash-loop/config`、`POST /api/mev/settings`、`POST /api/mev/tokens`、`POST /api/varlighter/settings`、`POST /api/varlighter/commands/settings`、`POST /api/varlighter/commands/v1/settings`，调杠杆，以及任务接管 `POST /api/jobs/:id/adopt-strategy`；
     - **强平与急停/释放（`force_unwind`）**：人工强平、急停、修改跨策略 L205 保证金配额 `POST /api/risk/l205/quotas`，以及 `POST /api/jobs/:id/release-strategy`、`POST /api/jobs/:id/confirm-not-created`；
     - **凭据与安全策略（`wallet_credential` / `security_policy`）**：钱包/私钥/RPC 与交易所凭据导入及移除含 `/api/varlighter/live/keys*`、`/api/apyx/{flash-loop,exec}/wallet/rpc`、`/api/mev/setup/rpc`，Variational 会话录入与刷新（`POST /api/monitor/oil/exchanges/variational/session`、`POST /api/monitor/oil/exchanges/variational/session/refresh`、`POST /api/native-spread/var-session/refresh`、`POST /api/asset/variational/session/refresh`），授权/部署金库，关闭 2FA/重置恢复码，已激活二次校验时的 `/api/security/totp/{setup,confirm}` 与 `/api/security/settings`，以及修改备用告警通道。
     - **系统版本更新与服务重启（`system_update`）** 仅用于 `POST /api/update/apply`。使用 `update` 范围，通过验证后签发专属 Cookie，服务端核对登录会话、浏览器证明、User-Agent、验证策略和因子标记。常规动态码与恢复码的使用不重置授权，重置恢复码或更换验证因子会撤销授权。
   - `POST /api/security/step-up` 接受验证器动态码、恢复码或当前登录密码。`scope` 由前端根据挑战传入，服务端对每个写入路径重新判定。`trade` 与 `standard` 分别用于交易和敏感管理操作，普通令牌各自有效 5 分钟。`risk` 仅用于杠杆及配额，授权 30 分钟。`disable` 和 `regenerate` 仅接受动态码或恢复码，按目标操作分别签发、60 秒到期，放行前同步消费一次，业务失败也须重验。
   - 仅 `trade` 可选 `tradingMode: true`。验证成功时返回独立的会话 Cookie，响应体不提供可复用的交易令牌。`src/security/step-up-scope.ts` 列出可使用交易模式的指令，金库急停和策略配置等操作保持短时校验。`GET /api/security/status` 返回交易模式剩余时间和空闲锁定倒计时。当前浏览器可见且有焦点时，真实按键、点击、触控和滚轮事件每 10 秒最多上报一次。浏览器只在本地存储上报开关，凭证不写入浏览器存储 API。服务端按收到活动的时间计时，延迟、离线或禁止存储可能使锁定提前。
   - `web/src/api.ts` 仅复用对应范围的内存令牌。同范围的非逐次校验共用弹窗，冲突请求在业务派发前明确拒绝，重新操作时沿用各模块原有的请求编号规则。全局弹窗随急停打入主包，验证通过后按原方法、请求体和 `requestId` 最多重放一次。取消、空 `methods`、安全配置异常均不派发业务请求。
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
  - `src/security/step-up.ts` 与 `step-up-scope.ts` 负责分级、签发、校验、吊销和未开启 2FA 时的可选密码校验。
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
  - `web/src/settings/security-audit.css`、`web/src/shared/step-up-modal.css` 沿用平台主题，不使用内联样式。
  - `web/src/shared/step-up-client.ts`（仅 JS 内存短期令牌、单飞弹窗协调器、fail-closed 挑战解析与 `StepUpCancelledError`）。
  - `web/src/shared/StepUpModal.tsx`（随 `KillSwitchDialog` 静态打入主包的全局二次校验弹窗，支持 6 位 TOTP/恢复码与登录密码切换、限流倒计时、取消/Esc 关闭与顶层 `<dialog>` 堆叠）。
  - `web/src/settings/security-audit-form.ts`（无 DOM 依赖纯逻辑与格式化/筛选/导出辅助，共享 `step-up-client.ts` 内存令牌）。
  - `web/src/settings/SecuritySettingsPanel.tsx`（嵌入 `web/src/settings/SettingsPage.tsx`，复用共享内存令牌并在开启/关闭/重置恢复码时清空旧令牌）。
  - `web/src/settings/AuditLogPage.tsx`（`#/audit` 懒加载页面）。
  - `web/src/route-parse.ts`、`web/src/workspace-nav.ts`、`web/src/App.tsx`（挂载 `StepUpModalHost`）、`web/src/TerminalShell.tsx`、`web/src/api.ts`（自动附带内存 `x-pa-stepup-token`、`403 step_up_required` 单飞弹窗原号重放与 `401`/登出清理）。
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
- 全局弹窗覆盖受保护的业务页，业务模块保留各自的预览、确认与原号核对。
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
  - `update_grants(session_hash, proof_hash, epoch, issued_at)` 保存更新授权摘要、验证策略与因子标记及签发时间。每个会话一条，最长 24 小时，最多 128 条。
  - `trading_grants(session_hash, proof_hash, epoch, issued_at)` 保存 24 小时交易模式授权摘要（覆盖日常交易、调杠杆与策略参数）、共享因子代次及签发时间。每个会话一条，最长 24 小时，最多 128 条，重启保留。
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
| `POST /api/security/step-up` | 分范围校验。`scope: 'trade'` 支持 `tradingMode: true`（下发 24 小时持久 `_trade` Cookie，`Max-Age=86400`，重启保留；未开启时下发 5 分钟页内内存 `trade` 令牌） | `x-pa-executor: 1` + 持久化限速 |
| `POST /api/security/trading-mode/exit` | 立即清除本浏览器 `_trade` Cookie（`Max-Age=0`）并撤销本会话持久化与内存二次校验授权；安全库删除失败时仍清除 Cookie 并返回 `500 trading_mode_exit_not_persisted` | `x-pa-executor: 1` |
| `POST /api/security/settings` | 开关未启用 2FA 时的密码二次校验策略 | `x-pa-executor: 1`（已激活二次校验时须带 `x-pa-stepup-token`） |
| `GET /api/security/key-rotation` | 密钥与热钱包轮换元数据与超期提醒列表 | 会话 |
| `POST /api/security/key-rotation/mark-rotated` | 标记条目已轮换并重置本周期提醒状态 | `x-pa-executor: 1` |
| `POST /api/security/key-rotation/register` | 手工登记脱敏密钥/热钱包追踪条目 | `x-pa-executor: 1` |
| `POST /api/security/key-rotation/remove` | 移除手工登记的追踪条目 | `x-pa-executor: 1` |
| `POST /api/security/key-rotation/defaults` | 修改默认轮换周期（API Key / 热钱包，7–365 天） | `x-pa-executor: 1` |
| `GET /api/security/audit` | 按 `action`/`outcome`/`q`/`from`/`to`/`before`/`limit` 查询审计流水及完整性摘要 | 会话 |
| `POST /api/security/audit/verify` | 立即全量复验哈希链完整性 | `x-pa-executor: 1` |
| `GET /api/security/audit/export` | 按筛选条件导出 CSV/JSON 载荷（含公式注入中和） | 会话 |
