# Var token（vr-ll-token）自动续期 R3 审查记录

2026-12-02，R3（认证会话长期凭据存储、TS/Python 传输层 `POST /api/auth/refresh` 白名单放行、后台自动续期状态机与登录态手动续期接口：`vr-ll-token` 选填接入与 1 小时 `vr-token` 到期前静默换发）。基于 `origin/main`（`dacc18e`，`v0.147.0`；开发初稿基于 `649d6f2`），目标版本 `v0.148.0`，回滚版本 `v0.147.0`（`sudo bash install.sh --version v0.147.0`；`monitor-variational-session.json` 保持 `version: 1`，新增字段 `llToken`、`address`、`llUpdatedAt`、`llExpiresAt`、`lastRefreshedAt` 均为可选，旧版本读取时忽略额外字段，回退无需修改配置或迁移数据）。影响面、设计边界与回滚详见 [monitor.md](../monitor.md)「M-3d-3」。范围：

- **后端与传输**：`src/redact-diagnostic.ts`、`src/vendor/variational-market.mjs`、`src/vendor/variational-market.d.mts`、`src/monitor/variational-transport.ts`、`scripts/variational-request.py`、`src/monitor/variational-session.ts`、`src/service/monitor.ts`、`src/http.ts`
- **页面**：`web/src/MonitorVariationalSession.tsx`、`web/src/monitor-variational.ts`、`web/src/read-view-client.ts`、`web/src/styles.css`
- **测试与文档**：`test/monitor-fake.ts`、`test/monitor-variational.test.ts`、`test/read-token.test.ts`、`test/read-view.test.ts`、`docs/monitor.md`、`docs/live-results.md`、`docs/reviews/2026-12-02-var-token-auto-refresh.md`
- **本次不做（已登记）**：资产账本（`src/asset/` 与 `scripts/variational-balance.py`）和从工作台导入（`import-monitor-variational.ts`）暂不接入 `vr-ll-token`；真实账户上 `omni.variational.io/api/auth/refresh` 的实际表现登记在 [live-results.md](../live-results.md)「待实测」。

经三轮独立只读审查（每轮新开独立只读 `research` 子代理，只传入差异范围、规则文件与待核查重点，不传入作者自评与结论）。第 1 轮发现 0 P0、2 P1、2 P2、2 P3（已全修）；第 2 轮发现 0 P0、1 P1、2 P2、0 P3（已全修）；第 3 轮增量复审结论为 **P0 = 0、P1 = 0（通过合并门槛）**，另有 3 项 P2 与 1 项 P3 也已在同批补齐并重跑验证。

| 轮次与级别 | 问题 | 处理 |
| --- | --- | --- |
| 第 1 轮 P1 | 删除或损坏 `monitor-variational-session.json` 后，后续周期仍把内存会话写回磁盘（L207 复活风险） | 已修：引入 `diskReady` 状态，文件缺失/损坏/非 600 时置 `false`，`loop`、`performRefresh` 与 `commit` 均阻止写盘与复活，仅经页面 `update()` 或有效磁盘重建恢复；补单测覆盖删文件、多轮循环与坏 JSON 不被覆盖 |
| 第 1 轮 P1 | 28 秒换发窗与 30 秒过期余量冲突，导致窗内返回相同 `vr-token` 时落入 30 秒退避而非 5 秒重试 | 已修：区分换发与未换发口径，仅 `rotatedToken` 为真时要求 `> now() + 30_000`，同 token 响应要求 `> now()` 并按 5 秒重试；补窗内同 token 单测 |
| 第 1 轮 P2 | `inFlightRefresh` 未绑定 `revision`，并发 `update()` 后 `refreshNow()` 或 `loop()` 可能复用旧版本在途请求（L089） | 已修：`inFlightRefresh` 绑定 `{ revision, promise }`，异常/提交/调度路径均复核版本号；补并发 `update()` 竞态单测 |
| 第 1 轮 P2 | `parseVariationalSetCookies` 未跳过非零的过去 `Expires` | 已修：改为 `chosen !== null && chosen <= now` 一律跳过；补 `1970-01-01 00:00:01` 等多场景单测 |
| 第 1 轮 P3 | 新 token 处于 30 秒过期边缘分支缺少 `lastLoggedLlFailure` 去重日志 | 已修：补齐与其他不可用分支一致的去重日志 |
| 第 1 轮 P3 | `web/src/read-view-client.ts` 的 `changesScope` 未匹配 `/variational/session/refresh` | 已修：正则扩展为 `/\/(?:control\|variational\/session(?:\/refresh)?)$/` |
| 第 2 轮 P1 | 返回相同 `vr-token` 同时轮换 `vr-ll-token` / `llExpiresAt` / `address` 时，仍套用 30 秒余量且因自增 `revision` 跳过 `nextRefreshAt` 导致紧循环 | 已修：`requiredMinExpiry` 仅对 `rotatedToken` 生效，`outcome` 返回确认后版本号，`loop` 据此设置 `nextRefreshAt`；且 `!rotatedToken` 时保留原 `observation`/`observationReason`（不误清 `rejected`） |
| 第 2 轮 P2 | `autoRefreshView()` 中 `unavailable` 排在 `llExpiresAt <= now()` 之前，与 `loop()` 停试条件不一致 | 已修：先判定 `llExpiresAt <= now()` 再看 `unavailable`，两端统一转为 `rejected` |
| 第 2 轮 P2 | 缺少 `!rotatedToken && rotatedLl`（窗内外）、删改坏文件恢复及 `session/refresh` 读视图失效单测 | 已修：补齐三类场景，并按 3 秒限流推进虚拟时钟 |
| 第 3 轮 P2 | `refreshNow()` await 期间若被并发 `update()` 或外部导入推进 `revision`，仍返回 200 或 400 而非 `409 session_conflict` | 已修：记录进入前 `snapRevision`，返回后版本变更或提交丢弃时统一抛 `409 session_conflict`；更新竞态用例断言 |
| 第 3 轮 P2 | `test/read-view.test.ts` 仅覆核在途读中止，未覆核 `ReadViewCache` 缓存基线清零 | 已修：改用 `ReadViewCache` / `readViewReply` 先命中版本协商，再验证 `session/refresh` 后重发请求头重置为 `'1'` |
| 第 3 轮 P2 | `autoRefreshView()` 在 `!diskReady` 时仍报 `ready`；缺 `observation === 'rejected'` 下同 token 轮换 `llToken` 冷却及 `llExpiresAt` 停试单测 | 已修：`!diskReady` 时 `autoRefreshView()` 返回 `unavailable` 与 `refreshProblem`；两项单测已补齐 |
| 第 3 轮 P3 | 401 回退 `ask(null)` 前仅核对 `state.revision === snap.revision` 未核对 `diskReady` | 已修：改为 `diskReady && state.revision === snap.revision` |

已运行：

- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`，零错误，已于第 3 轮补修及变基后重跑）。
- `pnpm build:web`（成功产出 `web/dist`，已于最终代码稳定后重跑）。
- Windows 定向单测：`test/read-view.test.ts`、`test/varlighter.test.ts`、`test/monitor-control.test.ts`、`web/test/api.test.mjs`、`web/test/live-resource.test.mjs` 全部通过；`test/monitor-variational.test.ts` 与 `test/read-token.test.ts` 中全部新增逻辑、TS/Python 白名单对等、脱敏、竞态、删坏文件保护与 HTTP 接口用例通过，仅 3 处依赖 Linux POSIX `0o600` 权限检查的既有断言在本机 Windows 失败（`438 !== 384`，交由 Ubuntu Linux CI 核验）。
- 替身后端浏览器实测：基于 `node scripts/dev-monitor.ts --port 4731` 在 1280×900 与 390×844 视口完成页面验收（填写 `vr-token` + `vr-ll-token` 保存、启用自动续期后双密码框清零、点击「立即续期」更新到期时间与最近续期、控制台 0 报错、390px 无横向溢出）。
- Linux Ubuntu GitHub Actions CI（`main` CI 全套单元测试含 POSIX `0o600` 与 `deploy/test-install.sh`）：见发布推送后 `main` CI 与 Release 工作流运行结果。

未运行与限制：

- 本机 Windows 不支持 POSIX `0o600` 文件模式位（`statSync().mode & 0o777` 返回 `0o666`）且禁用 WSL，上述 3 处权限断言及依赖 `0o600` 启动恢复的分支与 `deploy/test-install.sh` 全量交给 Ubuntu Linux CI。
- 未在真实服务器与真实 Variational 账户上实测 `POST https://omni.variational.io/api/auth/refresh`，待用户更新服务器后按 [live-results.md](../live-results.md) 核验。
