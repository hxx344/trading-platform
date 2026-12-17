# Wave 2：全平台总览驾驶舱、跨策略风控聚合与一键全局急停（w2-cockpit）

2026-12-18，R3。回滚基线：**`v0.310.0`**（主工作树已对齐最新 `origin/main` `0e43e22c` / `v0.310.0`；研发分叉基线为 `v0.307.1` / `25015fe5`）。独立新建 `risk-control.sqlite`，不修改主库 `executor-live.sqlite` 或任何既有模块状态库结构；回退至 `v0.310.0` 零迁移、无损，残留的 `risk-control.sqlite` 不被旧版本读取。详见 [docs/global-risk.md](../global-risk.md)。

## 范围与方法

- 双路首轮 R3 独立只读审查：由 `w2-verifier-risk`（#69）与 `w2-verifier-sec`（#70）对研发分支 `swarm-w2-cockpit-2845f162` 首版 `25015fe5..d797ebe3`（`R1_SHA=d797ebe3`，32 文件）独立深审，逐一对照下游真实生产模块契约检出 5 组 P0/P1 阻断与 4 条 P2 建议项。
- 增量复审：作者基于 `d797ebe3` 打增量修复提交 `FIX1_SHA=80298c3f`（7 文件，#75），由 `w2-verifier-sec` 完成 `d797ebe3..80298c3f` 增量复审批准（#77，P0=0、P1=0、P2=0）。
- 主工作树合入：在 `5646eac1`（含 `w2-sec-audit` + `w2-obs-logs`）之上 cherry-pick 至 `2d139aa2`（首版）与 `2c89bf79`（R3 修复），在 8 处接线文件（`src/service/main.ts`、`test/workspace-nav.test.ts`、`web/browser/{loading-fixture,loading.test}.mjs`、`web/src/{App,TerminalShell}.tsx`、`web/src/{route-parse,workspace-nav}.ts`）完整共存 `#/overview` 与 `#/audit` 及 `cockpit.close()`/`security.close()`/`obs.close()`，并将 `web/browser/sidebar.test.mjs` 全量菜单断言由 29 项同步为 30 项（1280×800 仍 0 纵向滚动条、0 横向溢出）。注：`src/service/main.ts` 的 `readL205` 接线待 `w2-l205-arbiter` 合入时统一接上。
- 实际改动文件（`git diff --name-only 5646eac1..2c89bf79`，共 32 个）：
  - 新增（12 个）：`docs/global-risk.md`、`src/service/{cockpit-http,cockpit-wiring,global-risk,kill-switch}.ts`、`test/global-risk.test.ts`、`web/browser/overview.test.mjs`、`web/src/{KillSwitchDialog,OverviewPage}.tsx`、`web/src/overview-model.ts`、`web/src/{kill-switch-dialog,overview}.css`
  - 修改（20 个）：`src/asset/{positions-service,store}.ts`、`src/service/{executor-modules,main}.ts`、`test/{web,workspace-nav}.test.ts`、`web/browser/{capacity,cex-wick.test,loading-fixture,loading.test,monitor-loading.test,sidebar.test}.mjs`、`web/src/{App,TerminalShell}.tsx`、`web/src/{route-parse,workspace-nav}.ts`、`web/src/shell.css`、`web/test/{cex-wick-form,fundingbook-form,native-spread-form}.test.mjs`

## 双路首审发现与增量闭环（#69 / #70 -> #75 -> #77）

| 等级与编号 | 触发与影响 | 修复与失败路径验证（`d797ebe3..80298c3f` / `2c89bf79`） |
| --- | --- | --- |
| #69 P0-1 / #70 P0-3 | CrossEx 急停 `command('control', ...)` 漏传必填字段 `confirm: true` 导致真实入口 100% 校验失败；且漏检 `working`/`inBatch`/`pendingId` 在途批次残态 | `src/service/cockpit-wiring.ts` 补 `confirm: true` 并在停机前后及无运行 job 分支均检查 `working \|\| inBatch \|\| pendingId`，存在即诚实返 `unknown`；已核对对齐 `v0.310.0`（`0e43e22c`）后 `src/crossex/service.ts` 完全兼容；`test/global-risk.test.ts` 补真实契约回归 |
| #69 P0-2 / #70 P0-1 | Bybit 期权真实 `stateView().tasks` 为数组、`rfqView()` 为 `{ rfq, finished }`，`isObj` 与小写状态误判导致急停静默跳过并谎报 `idle` | `cockpit-wiring.ts` 新增 `extractOptionsTaskList` 兼容数组/字典，RFQ 改读 `rfqView.rfq` 按 `finished === false` 判定，无 `rfqId`（如 `CreationUnknown`）返 `unknown`；`global-risk.ts` 同步修复数组统计与 `size*(markPrice\|\|avgPrice)` 名义计算 |
| #69 P0-3 | MEV 远端 Worker `offline`/`degraded`/`incompatible`/`stale` 或本地 `setup.stage === 'ready'` 缺 `mode` 时 fail-open 谎报 `idle` | `cockpit-wiring.ts` 与 `global-risk.ts` 改为 fail-closed：远端失联/陈旧返 `unknown`、本地坏库返 `failed`，仅确认本地未配置或在线新鲜 `observe` 才返 `idle`，总览同步标 `error`/`danger` 并计入 `missingSources` |
| #70 P0-2 / #69 P1-3 | ExDiv 除息套利自动规则嵌套在 `raw.events[i].autoRule`（顶层无 `autoRules`），致急停跳过规则禁用；且漏检 `positions.status === 'closing'` | `cockpit-wiring.ts` 与 `global-risk.ts` 新增 `extractExDivAutoRules` 提取 `events[i].autoRule`（兼回退 `autoRules`），并检测 `closing` 持仓在急停中返 `unknown` |
| #70 P0-4 / #69 P1-2 | `apyx-exec` 漏检 `activeKyberOrders` 通道在途买单；`cex-wick` 过渡态（`pausing`/`draining`/`shadow`）、`unwinding` 持仓与 `lossCooldownUntil` 冷却期误判 `idle` | `apyx-exec` 急停前后合并核查 `activeOrders + activeKyberOrders`（任一路残余返 `failed`）；`cex-wick` 仅 `stopped\|halted` 且 0 挂单、0 `unwinding`、无冷却期才返 `idle`，其余一律调用 `emergencyCancel` |
| #69 P1-1 / #70 P1-1 | 6 大实盘策略（`cex-wick`/`apyx-exec`/`apyx-flash-loop`/`exdiv-arb`/`options`/`dex`）持仓与 DeFi 抵押字段名与真实类型不符、未过滤 `shadow`/`observe` 影子仓、`cex-wick` 未按 `id` 去重、DEX `scalp` 单边方向误当双腿零 Delta | `global-risk.ts` 逐一对齐 6 模块真实生产结构（含 `scaleRawBigInt`、Morpho `collateralApy`/`debtUsdc`、`stuck` 异常态、`ScalpLivePosition` 单边方向独立入账）并补齐同构聚合单测 |
| P2×4 | 跨会话复用同 `requestId` 未返 409；DEX 非 200 丢状态码；`KillSwitchDialog` 502/503/504 未沿用原 `requestId`；资产缓存去重口径未入文档 | `kill-switch.ts` 校验 `sessionHash` 跨会话返 `409 request_reused`；DEX 保留 HTTP 状态码；`KillSwitchDialog.tsx` 传入自定义 `settles` 排除 502/503/504（浏览器场景 C 504 实测通过）；`docs/global-risk.md` 明确记录 `(venue, baseSymbol, side)` 去重口径 |

增量复审确认 P0=0、P1=0、P2=0（#77）。

### 跨切片集成登记（`w2-sec-audit` 二次校验互动）

- `src/security/step-up.ts:191-196` 将 `POST /api/risk/kill-switch` 纳入 `emergency_stop` 高危写接口。未启用 2FA 且 `requireWithout2fa=false`（默认）时正常放行；启用 2FA（或 `requireWithout2fa=true`）后后端强制校验 `x-pa-stepup-token`（缺令牌返 `403 step_up_required`）。因 `docs/security-audit.md` §1.4 本轮统一未改造各业务弹窗，`web/src/KillSwitchDialog.tsx` 当前未携带内联二次校验输入，开启 2FA 后的急停交互衔接已显式上报协调者裁决。

## 已运行

- **独立复审实测（`swarm-w2-cockpit-2845f162` / `80298c3f`，#77）**：
  - `pnpm check`：0 报错；`pnpm run lint:ts`：生产 1122 / 测试 506，0 违规；`pnpm build:web`：通过。
  - 8 套定向单测（`global-risk` / `architecture` / `workspace-nav` / `read-token` / `any-signal` / `cex-wick-form` / `fundingbook-form` / `native-spread-form`）：104/104 通过。
  - 4 套浏览器验收（`overview` / `sidebar` / `loading` / `cex-wick`）：13/13 通过（1280/390 双视口 0 溢出、0 内联 `style=`，含 504 原 `requestId` 幂等续查）。
- **主工作树三路联合合入后回归（`0e43e22c..2c89bf79`，含 `w2-sec-audit` + `w2-obs-logs` + `w2-cockpit`）**：
  - `pnpm check`：0 报错（退出码 0）。
  - `pnpm run lint:ts`：通过（生产文件 1142 个、测试文件 512 个，0 违规，`as unknown as` 114/114，遗留 `any` 2/2，耗时 2250 ms）。
  - `pnpm build:web`：通过（2347 modules，519 ms；`index.css` 44.60 kB，`OverviewPage.css` 7.05 kB、`KillSwitchDialog.css` 3.06 kB、`StatusPage.css` 11.83 kB 均独立懒加载）。
  - 13 套联合单测（`global-risk` / `security-audit` / `metrics-and-logs` / `workspace-nav` / `architecture` / `read-token` / `read-token-runtime` / `http` / `executor-modules` / `lint-ts` / `cex-wick-form` / `fundingbook-form` / `native-spread-form`）：176 通过 / 0 失败 / 2 跳过（均因无 `v0.166.2` 旧版源码，耗时 25.56 s）。
  - 7 套联合浏览器验收（`$env:TP_WEB_TEST_DIST='web/dist'; node --test --test-timeout=90000 web/browser/overview.test.mjs web/browser/security-audit.test.mjs web/browser/observability-logs.test.mjs web/browser/session.test.mjs web/browser/sidebar.test.mjs web/browser/loading.test.mjs web/browser/cex-wick.test.mjs`）：22/22 通过（0 失败、0 跳过，耗时 14.68 s；默认首页 `#/overview` 首屏解码 373,535 B / gzip 114,285 B 通过；30 项两列侧栏无滚动溢出）。

## 未运行

- 真实交易所实盘环境全局急停执行、Linux `systemd` 多进程运行态与完整 GitHub Actions Linux CI（当前为 Windows PowerShell 5.1 本机环境，待推送主线后由 Linux CI 验收）。
