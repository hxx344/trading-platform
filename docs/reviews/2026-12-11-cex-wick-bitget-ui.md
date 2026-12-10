# 审查记录：`cex-wick` Bitget 合约目录容错与前端页签/状态交互修复

- **日期**：2026-12-11
- **风险等级**：**R2（中风险）** — 涉及 Bitget 公开合约目录解析容错（`src/live/bitget-market.ts`）、`cex-wick` 选币异常日志与状态透传（`src/cex-wick/engine.ts`）以及 `#/cex-wick` 前端样式加载、路由兜底、页签显示与场馆健康态文案/色标修复。
- **回滚基线**：**`v0.262.0`**（`04c8ccbf`，无数据库结构变更、无凭据或配置落盘格式变更，可无损回滚）。
- **目标版本**：**`v0.262.2`**（`v0.262.1` 主线 CI 检出 `test/workspace-nav.test.ts` 要求 `#/cex-wick/unknown` 回落至 `status`，已在下一提交对齐后重新发版）
- **审查范围与提交链**：
  - 主线基线（`origin/main`）：`04c8ccbf`（`v0.262.0`）
  - 功能基线（`R1_SHA`）：`9149648d`（变基前 `f6e6d130`，`fix(cex-wick): 修复 Bitget 合约目录被中文合约打断及接针页签样式与跳转问题`）
  - 审查整改（`FIX1_SHA`）：`59a057ce`（合并变基前 `e2b1bf6e` + `a131274c`，`fix(cex-wick): 补齐复审建议的失败路径测试与场馆状态边界`）
- **最终结论**：**通过（P0 = 0，P1 = 0，P2 = 0，P3 = 0）**

---

## 1. 首轮独立 R2 审查（`R1_SHA`，只读 `flash` 子代理 `b7944b78`）

共检出 **0 P0 / 0 P1 / 1 P2 / 4 P3**，全部在 `FIX1_SHA` 中闭环修复：

| 编号 | 级别 | 问题描述 | 修复落地 | 闭环验证 |
| :--- | :--- | :--- | :--- | :--- |
| P2-1 | P2 | 缺少三类失败路径测试：`status === 'stopped'` / `enabled: false` 对 `venueError` 的优先级、`WickEngine.refreshUniverse` 记录 `venueErrors` 异常日志、以及浏览器验收中 `venueErrors` 告警展示 | 分别在 `web/test/cex-wick-form.test.mjs`、`test/cex-wick.test.ts` 与 `web/browser/cex-wick.test.mjs` 补齐断言 | `59a057ce` + 全部测试通过 + 增量复审通过 |
| P3-1 | P3 | `VenueStatusCard` 的 `pubStatusText` 未优先判断 `!venueState.enabled`，关闭场馆时可能残留展示「未订阅（选币异常）」或「未订阅（无候选标的）」 | `web/src/CexWickPage.tsx` `pubStatusText` 首位增加 `!venueState.enabled ? '已开关关闭'` | `59a057ce` + 增量复审通过 |
| P3-2 | P3 | `VenueStatusCard` 未配置场馆的「参数与风控 → 更换账户」链接未触发 `onOpenLiveSetup`，因设置页把账户卡片下移后可能无法自动滚至底部 | `VenueStatusCard` 透传 `onOpenLiveSetup`，点击链接触发 `openLiveSetup()` 切页并滚到 `AccountCredentialsCard` | `59a057ce` + 增量复审通过 |
| P3-3 | P3 | `venueHealthLabel` 实盘模式未在 `!publicFeedHealth.connected && subscribedCount === 0` 时返回「无候选标的」，与观察/模拟盘口径不完全一致 | `web/src/cex-wick-form.ts` 实盘分支补充 `无候选标的` 文案与同步色标（见第 2 节） | `59a057ce` + 单测验证 |
| P3-4 | P3 | `src/live/bitget-market.ts` `loadCatalog` 允许前后带空格的 `row.symbol` 落入静默跳过而非显式报错 | 增加 `row.symbol.trim() !== row.symbol` 拒绝并抛 `合约名无效`，补充 `test/live-bitget.test.ts` 断言 | `59a057ce` + 单测验证 + 增量复审通过 |

---

## 2. 第二轮独立增量复审（`f6e6d130..e2b1bf6e`，只读 `flash` 子代理 `3197f270`）

- **结论**：**放行（P0 = 0，P1 = 0，P2 = 0，1 P3）**。
- 原 P2-1、P3-1、P3-2、P3-4 均确认真闭环且无回归。
- 检出 1 处 P3：`web/src/cex-wick-form.ts` 在实盘模式下私有流已连（`streamHealthy: true, privateStreamHealth.connected: true`）且公开流无候选标的（`!publicFeedHealth.connected && subscribedCount === 0`）时，`venueHealthLabel` 返回「无候选标的」而 `venueHealthTone` 仍返回 `'ok'`（绿色）。
- **当场闭环**：在 `venueHealthTone` 实盘分支同步补齐 `if (!v.publicFeedHealth.connected && v.publicFeedHealth.subscribedCount === 0) return 'warn';`，并在 `web/test/cex-wick-form.test.mjs` 补齐对应色标与文案断言，并入 `59a057ce`，重跑 `pnpm check`、`pnpm build:web`、`web/test/cex-wick-form.test.mjs` 与 `web/browser/cex-wick.test.mjs` 全通过。

---

## 3. 验证结果与未覆盖限制

- **本地已运行（Windows，最终代码与测试修订后均通过）**：
  - `pnpm check`：通过
  - `pnpm build:web`：通过
  - `node --test --test-reporter=dot test/live-bitget.test.ts test/cex-wick-venues.test.ts test/cex-wick-feeds.test.ts test/cex-wick.test.ts web/test/cex-wick-form.test.mjs`：全部通过
  - `node --test --test-reporter=dot web/browser/cex-wick.test.mjs`：全部通过（`1280×800` 与 `390×844` 双视口覆盖总览/选币/设置/历史四页签真实点击与 `aria-current`、`.vl-tabs`/`.section-head`/`.vl-badge` 计算样式、未激活向导态隐藏无效页签、观察模式 `venueErrors.bitget` 告警与热接入升级，零 `pageerror`/CSP 违例/横向溢出）
  - 实网只读探针（PowerShell）：直连 Bitget 公开 REST `/api/v2/mix/market/contracts`（实测 926 条含 `龙虾USDT`/`牛来USDT`/`哈基米USDT` 三条中文合约，跳过后 923 条 ASCII / 460 条 normal USDT 加密永续）与公开 WS `wss://ws.bitget.com/v2/ws/public`（`books1` + `trade` 正常回推）
- **Windows 本地未覆盖（交由 Linux GitHub Actions CI 验证）**：
  - `test/web.test.ts` 符号链接用例（Windows 普通用户无 `symlink` 权限）及其他 POSIX 权限/部署脚本测试
