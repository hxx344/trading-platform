# Wave 2：全局前端 Step-Up 二次校验弹窗桥接与 L205 配额路由纳管（w2-stepup-bridge）

2026-12-18，R3。回滚基线：**`v0.310.0`**（主工作树已对齐最新 `origin/main` `0e43e22c` / `v0.310.0`）。本切片作为 Wave 2 跨切片衔接（解决 #79 集成发现：开启 2FA 后 `KillSwitchDialog` 等高危业务弹窗无内联二次校验输入，以及新落地的 `POST /api/risk/l205/quotas` 纳入高危二次校验），纯前端内存态令牌管理零落盘、不修改任何 SQLite 表结构或 `config.json` 格式；回退至 `v0.310.0` 零迁移、无损。详见 [docs/security-audit.md](../security-audit.md)。

## 范围与方法

- 独立只读审查：由 `w2-verifier-sec` 按 `docs/code-review.md` D1–D7、`docs/frontend.md` 第 7 条及 `LESSONS.md`（L207、L229）对研发分支 `swarm-w2-stepup-bridge-45eccfd2` 进行两轮审查——首轮深审 `c6f1a2d4..266403bf`（`R1_SHA=266403bf`，#85 → #86 检出 1 P1 + 2 P2），增量复审 `266403bf..4c9c6dfe`（`FIX1_SHA=4c9c6dfe`，#87 → #88 批准，P0=0、P1=0、P2=0）。
- 主工作树合入与测试对齐：
  - 在 `e69bb00c`（已含 `w2-sec-audit` + `w2-obs-logs` + `w2-cockpit` + `w2-l205-arbiter`）之上零冲突 cherry-pick 至 `6b2c7b5f`（首版）与 `8f1d9969`（R3 修复）；
  - 在 `70718cf3` 将 `test/security-audit.test.ts` 中 `POST /api/risk/l205/quotas` 的原分支临时 `moduleHttp` 替身对齐为已合入的真实 `operationsHttp` `views.l205` 处理器并清理未用导入。
- 实际改动文件（`git diff --name-only e69bb00c..70718cf3`，共 11 个）：
  - 新增（3 个）：`web/src/step-up-client.ts`、`web/src/StepUpModal.tsx`、`web/src/step-up-modal.css`
  - 修改（8 个）：`docs/security-audit.md`、`src/security/step-up.ts`、`test/security-audit.test.ts`、`web/browser/security-audit.test.mjs`、`web/src/{App,SecuritySettingsPanel}.tsx`、`web/src/{api,security-audit-form}.ts`

## 首审发现与增量闭环（#85 -> #86 -> #87 -> #88）

| 等级与编号 | 触发与影响 | 修复与失败路径验证（`266403bf..4c9c6dfe` / `8f1d9969`） |
| --- | --- | --- |
| P1 | `web/src/App.tsx` 模块级 `React.lazy(StepUpModal)` 在分块 404/断网后永久缓存拒绝状态，且 `<LazyBoundary>` 渲染在顶层 `<KillSwitchDialog>` 背后不可达；用户连续二次点击急停导致 `activeFlight` 与 `<KillSwitchDialog>` 永久死锁 | 移除模块级 `React.lazy`，改为按 `promptId` 动态 `import('./StepUpModal.tsx')` + 专用 `StepUpModalErrorBoundary`（不渲染不可达 `<div>`，`import` 失败与 `componentDidCatch` 均立即调用 `failStepUp(..., promptId)` 结算当前 flight），瞬时断网恢复后可重新加载；`web/browser/security-audit.test.mjs` 补连续两次分块 404 不锁死且恢复后原 `requestId` 完成的 Chromium 回归验收 |
| P2-1 | `StepUpModal.tsx` 与 `SecuritySettingsPanel.tsx` 直接以服务端绝对时间戳 `issued.expiresAt` 对比浏览器 `Date.now()`，跨时钟偏差 > 5 分钟时新令牌误判过期 | `step-up-client.ts` 新增 `resolveStepUpExpiresAt(issued, nowMs)` 优先按服务端相对 `ttlMs` 折算本地缓存过期时间，两处统一接入；单测与浏览器回归覆盖服务端落后 10 分钟场景且验证二次急停直接复用缓存令牌 |
| P2-2 | 并发会话失效窗口迟到签发可能回写新 flight；`api.ts` 登出成功分支未统一调 `invalidateStepUpSession()` | `completeStepUp`/`cancelStepUp`/`failStepUp` 增加 `expectedFlightId` 护栏丢弃过期 flight 回写；`StepUpModal.tsx` 透传 `prompt.id`；`api.ts` 登出成功分支统一调用 `invalidateStepUpSession()` 并补单测 |

二轮增量复审确认 P0=0、P1=0、P2=0（#88）。

## 已运行

- **独立复审实测（`swarm-w2-stepup-bridge-45eccfd2` / `4c9c6dfe`，#88）**：
  - `pnpm check`：0 报错；`pnpm run lint:ts`：生产 1144 / 测试 512，0 违规；`pnpm build:web`：通过（`index.css` 44.60 kB 严格 0 增长，`StepUpModal` 独立懒加载）。
  - `node --test test/security-audit.test.ts test/global-risk.test.ts test/architecture.test.ts`：41/41 通过。
  - `TP_WEB_TEST_DIST=web/dist node --test web/browser/security-audit.test.mjs web/browser/loading.test.mjs web/browser/session.test.mjs web/browser/sidebar.test.mjs`：17/17 通过（1280/390 双视口及 `stepup-modal-1280.png` 目视核验通过）。
- **主工作树五路终态联合回归（`0e43e22c..70718cf3`，含全部 5 个 Wave 2 切片）**：
  - `git diff --check`：0 异常。
  - `pnpm check`：0 报错（退出码 0）。
  - `pnpm run lint:ts`：通过（生产文件 1146 个、测试文件 513 个，0 违规，`as unknown as` 114/114，遗留 `any` 2/2，耗时 2250 ms）。
  - `pnpm build:web`：通过（2350 modules，522 ms；`index-mXVkLrqZ.css` 44.60 kB 零增长，`StepUpModal-Ctv0Khc6.css` 2.84 kB 独立懒加载）。
  - 9 套五路核心联合单测（`security-audit` / `global-risk` / `l205-arbiter` / `metrics-and-logs` / `architecture` / `read-token` / `executor-modules` / `workspace-nav` / `lint-ts`）：**134/134 全部通过**（0 失败、0 跳过，耗时 22.87 s；其中 `test/security-audit.test.ts` 17/17 通过含真实 `operationsHttp` `/api/risk/l205/quotas` 拦截与放行）。
  - 8 套受影响浏览器验收（`$env:TP_WEB_TEST_DIST='web/dist'; node --test --test-timeout=90000 web/browser/overview.test.mjs web/browser/security-audit.test.mjs web/browser/observability-logs.test.mjs web/browser/session.test.mjs web/browser/sidebar.test.mjs web/browser/loading.test.mjs web/browser/cex-wick.test.mjs web/browser/resource.test.mjs`）：**28/28 全部通过**（0 失败、0 跳过，耗时 16.16 s；首屏解码 379,849 B / gzip 116,475 B ≤ 170 kB 通过；30 项两列侧栏无溢出；0 内联 `style=`、0 CSP 报错）。

## 未运行

- Linux POSIX `0600` 权限与符号链接实测、真实多进程 `systemd` 运行态与完整 GitHub Actions Linux CI（待紧随本轮分支 CI 与主线发布 CI 在 Ubuntu runner 全量验收）。
