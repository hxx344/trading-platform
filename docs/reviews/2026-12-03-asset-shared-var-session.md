# 资产账本复用全局共享 Var 会话（v0.163.0）R3 审查记录

2026-12-03，R3（共享会话凭据复用、HTTP 路由与鉴权边界、资产同步与持仓缓存竞态、每日快照归因）。基于 `origin/main`（`9c65010`，`v0.162.1`；开发初稿基于 `4d3dda3`，随主线推进已合入 `v0.161.4` 账本查询拆出 `ledger-read.ts`、`v0.162.0` DEX `entropy_scalp` 与 `v0.162.1` 架构零循环收尾），目标版本 `v0.163.0`，回滚版本 `v0.162.1`（`sudo bash install.sh --version v0.162.1`；`asset.sqlite` 表结构与 `monitor-variational-session.json` 格式均无破坏性变更，新增可选字段 `sessionRevision` 被旧版忽略，回退无需迁库或迁移配置）。设计边界与运行方式详见 [asset.md](../asset.md)《Variational 复用共享会话》、[monitor.md](../monitor.md)「M-3d-3」及 [frontend.md](../frontend.md)。范围：

- **后端与服务**：`src/asset/types.ts`、`src/asset/ledger-read.ts`、`src/asset/sync.ts`、`src/asset/store.ts`、`src/asset/positions-service.ts`、`src/service/main.ts`、`src/http.ts`
- **前端与演示**：`web/src/monitor-variational.ts`、`web/src/MonitorVariationalSession.tsx`、`web/src/asset-connection-form.ts`、`web/src/AssetConnections.tsx`、`web/src/AssetPage.tsx`、`web/src/read-view-client.ts`、`web/src/styles.css`、`scripts/asset-demo.ts`
- **测试与文档**：`test/asset-shared-variational.test.ts`、`test/read-view.test.ts`、`web/test/asset-connection-form.test.mjs`、`docs/asset.md`、`docs/monitor.md`、`docs/frontend.md`、`docs/reviews/2026-12-03-asset-shared-var-session.md`

经三轮独立只读审查（每轮新开独立只读 `research` 子代理，仅提供差异范围、规范文件、相关经验条目与待核查重点，不传递作者自评与结论）。第 1 轮发现 `0 P0, 1 P1, 2 P2, 1 P3`（已全修）；第 2 轮发现 `0 P0, 0 P1, 0 P2, 1 P3`（满足 R3 放行门槛）；合入主线 `v0.161.4`/`v0.162.0` 后，第 3 轮变基增量复核确认核心代码迁移与零循环架构无缺陷，同时指出主线已再度推进至 `9c65010`（`v0.162.1`）等三项收尾项（`0 P0, 1 P1, 1 P2, 1 P3`），已无冲突变基至 `9c65010` 并闭合全部 3 项，随后重跑通过含 `v0.162.1` 空循环/零反向引用守卫在内的全部检查。

| 轮次与级别 | 问题 | 处理 |
| --- | --- | --- |
| 第 1 轮 P1 | `VariationalSessionForm` 默认 `20_000 ms` 写超时短于资产页保存/续期串行同步余额耗时（最坏 59s/71s），可能触发浏览器超时误报且未清理 DOM 密码框与刷新账本 | 已修：`MonitorVariationalSession.tsx` 新增可配置 `writeTimeoutMs`（取 `Math.max(20_000, writeTimeoutMs)` 并纳入依赖），`AssetConnections.tsx` 传入 `writeTimeoutMs={80_000}` 覆盖保存/刷新/移除最坏耗时，并更新 `docs/frontend.md` 说明 |
| 第 1 轮 P2 | `assembleLedger`（现位于 `src/asset/ledger-read.ts`）将 `parsed.sessionRevision === undefined` 视为匹配当前共享会话，导致升级或工作台导入遗留报错在健康共享会话下误显 | 已修：`assembleLedger` 严格仅在 `parsed && parsed.sessionRevision === sharedVariational.revision` 时沿用 `variational-status` 报错；`test/asset-shared-variational.test.ts` 改为测无 `sessionRevision` 的真实遗留行 |
| 第 1 轮 P2 | `test/asset-shared-variational.test.ts` 缺少真实 `createVariationalSession` 删/坏文件 L207 吊销、切钱包 `credentialVersion` 并发与缓存代际隔离、以及 404/429/502/503 与旧 delete 400 覆核 | 已修：在 `test/asset-shared-variational.test.ts` 补齐真实 `createVariationalSession` 删档与坏 JSON 恢复、同钱包续期 vs 切钱包 `credentialVersion` 隔离、404/400/429/502/503 及竞态覆盖 |
| 第 1 轮 P3 | `AssetConnections.tsx` 同时传 `onSaved` 与 `onRemoved` 导致移除后连发两轮刷新；`sync.ts` 未配置过 Var 时首次同步也会将原表 `'待连接 · 表格值'` 改写为 `'已断开 · 保留旧值'` | 已修：移除 `AssetConnections.tsx` 中重复的 `onRemoved`；`sync.ts` 新增 `shouldDisconnectRow` 区分初次未配置（保留 `'待连接 · 表格值'`）与曾配置/同步后断开（标记 `'已断开 · 保留旧值'`） |
| 第 2 轮 P3 | 从原油监控或原生跨所入口更新/续期共享会话或外部删档后，在下次 `POST /api/asset/sync`（30s 节流 / 60s 轮询）前，`ledger.assets` 中 `var` 行的旧同步 `error` 会短暂残留至下次同步自愈 | 登记并维持现状：已通过跨页读缓存失效、`sharedVarSlot` 实时切代与 `nativeSpread.varSession.remove` 联动覆盖主要入口；保留由下次 `sync` 自愈，不阻塞监控/原生跨所写接口 59s 同步 |
| 第 3 轮 P1 | 变基至 `91ac5ca` 期间 `origin/main` 再度推进至 `9c65010`（`v0.162.1` 架构重构清理既有循环与反向引用），导致待推提交与文档回滚版本滞后于主线 | 已修：无冲突变基至最新 `origin/main`（`9c65010`），并将 `docs/asset.md`、`docs/frontend.md` 与本记录的回滚版本同步为 `v0.162.1`；变基后重跑通过 `v0.162.1` 收紧后的 `test/architecture.test.ts` |
| 第 3 轮 P2 | 本审查记录仍停留于变基前版本口径，遗漏 `src/asset/types.ts`、`src/asset/ledger-read.ts` 与第 3 轮复核说明 | 已修：同步基线（`9c65010`）、目标/回滚版本（`v0.163.0` / `v0.162.1`）、变更文件范围、第 3 轮记录与变基后检查结果 |
| 第 3 轮 P3 | `src/asset/positions-service.ts:31` 通过 `./sync.ts` 中转导入 `AssetVariationalSession` 纯类型 | 已修：改为直接从 `./types.ts` 导入 |

已验证清单：

- **鉴权与凭据边界**：`/api/asset/variational/session*` 4 条路由均位于 `authorized(request)` 与 `x-pa-executor` 校验之后，未列入 `src/read-token.ts` 白名单（只读令牌返回 403），置身 `ASSET_WRITES` 之外以正确透传 `ContractError`（409/429/502/503）；响应与日志不泄露明文 token。
- **并发与缓存一致性**：`src/asset/ledger-read.ts`、`sync.ts`、`store.ts`、`positions-service.ts` 遵循 L089/L207 在读取与落盘前后核对 `configured`、`credentialVersion` 与 `revision`，401 上报 `rejected` 唤醒自动续期并在新 `sessionRevision` 时绕过 30s `SLOW_TTL`；同钱包续期保持每日快照 `generation` 连续，换钱包或删/撤会话立即失效；`web/src/read-view-client.ts` 统一清理 `/api/asset/`、`/api/monitor/oil/`、`/api/native-spread/` 缓存与在途读取。
- **架构与兼容性**：纯类型接口 `AssetVariationalSession` / `AssetVariationalSessionView` / `AssetVariationalStatus` 定义在 `src/asset/types.ts`（`sync.ts` 与 `store.ts` 仅纯类型重导出），`sync.ts` 经 `ledger-read.ts` 读取账本、`src/service/main.ts` 注入共享会话，通过 `v0.162.1` 零循环、零反向引用空基线 `test/architecture.test.ts`；完整保留 `v0.162.0` 的 `entropy_scalp` 同步逻辑；旧 `/api/asset/connections` 与 `/delete` 对 `variational` 返回 400 拒绝，不影响其他交易所连接与现有监控/跨所模块。

已运行：

- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`，0 错误，变基至 `9c65010` 并闭合第 3 轮意见后通过）。
- `pnpm build:web`（`vite build --config web/vite.config.ts`，变基至 `9c65010` 并闭合第 3 轮意见后通过）。
- Windows 定向单测与集成测试（变基至 `9c65010` 并闭合第 3 轮意见后全部通过）：
  - `node --test --test-reporter=dot test/architecture.test.ts test/asset-shared-variational.test.ts test/asset-sync.test.ts test/asset-http.test.ts test/asset-positions-service.test.ts test/asset-dex-spread.test.ts test/read-view.test.ts web/test/asset-connection-form.test.mjs test/native-spread.test.ts`
- 本次任务在变基前同步运行的关联模块既有测试（Windows 平台限制说明）：
  - `test/monitor-variational.test.ts`：22 个用例中 20 个通过，2 项失败均为本机 Windows 不支持 POSIX `0o600` 权限位（`438 !== 384`，位于第 223、250 行）。
  - `test/asset-source-import.test.ts`（本次未改动 `src/asset/source-import.ts`）：在 Windows 上因目录 `fsyncPath(directory, 'r')` 抛 `EISDIR`、POSIX `0o700`/`0o600` 权限断言及大请求 413 早断连 `ECONNRESET` 失败/超时。
- 替身后端无头浏览器验收（运行于第 1 轮 P1 微调 `writeTimeoutMs={80_000}` 与移除重复 `onRemoved` 及后续变基前）：通过 `node scripts/asset-demo.ts --port 4738` 在 `1280×800` 与 `390×844` 视口验证配置共享会话（200）、立即续期（200）、总览 `var` 显示 `$ 640.00`、移除会话（200）后显示 `$ 640.00` `'已断开 · 保留旧值'`，控制台与页面 0 报错、移动端无横向溢出；后续修改已重跑 `pnpm check`、`pnpm build:web` 及上述全部单测/集成测试。

未运行与限制：

- 本机 Windows 不支持 POSIX `0o600`/`0o700` 文件模式位与目录只读 `fsync`，且禁用 WSL；完整 Linux 单元测试（含 POSIX 权限断言与 `test/asset-source-import.test.ts`）及 `deploy/test-install.sh` 交由发布推送后的 Ubuntu Linux GitHub Actions CI 覆验。
- 未在真实服务器与真实 Variational 账户上联调同步与 `vr-ll-token` 自动续期，待部署 `v0.163.0` 后核实。
