# 原生跨所放开 Variational 非小时频（4h/8h）加密永续 R3 审查

2026-12-02，R3（修复 `v0.151.0` 在 `src/live/variational.ts`、`src/var-screener/feed.ts` 与 `web/src/native-spread-form.ts` 中误将合约标识固定字段 `funding_interval_s: 3600`（`P-<SYMBOL>-USDC-3600`）当作市场实际资金费结算周期过滤条件的问题，放开 Variational 全部 1:1 加密永续（含 8h `28800s` 主流币与 4h `14400s` 山寨永续）在原生跨所预览/下单、合约补全与 Var 筛选一键跳转中的支持；同步收紧 `quote()`/`place()` 与双边详情对非加密/`swap`/超 16 字符标的的默认拒绝边界，并基于 `StatsRejectionError` 隔离 `reduceOnly` 平仓减险单与瞬态/畸形统计目录异常）。基线 `626c82a`（`v0.151.1`），目标发布 `v0.151.2`，回滚版本 **`v0.151.1`**（不改 SQLite 表结构，保持历史库兼容基线 `v0.143.0`；回退至 `v0.151.1` 前须先停止涉及 4h/8h 周期 Variational 规则的自动任务、核实并结清在途单与双腿持仓后再切回旧版本）。

范围（相对 `626c82a` / `origin/main`）：

- 后端与连接器：`src/live/variational.ts`、`src/native-spread/details.ts`、`src/var-screener/feed.ts`
- 前端页面与表单：`web/src/App.tsx`、`web/src/VarScreenerPage.tsx`、`web/src/native-spread-form.ts`
- 测试与替身：`test/native-spread.test.ts`、`test/native-spread-details.test.ts`、`test/var-screener.test.ts`、`test/var-screener-fake.ts`、`scripts/dev-var-screener.ts`、`web/test/native-spread-form.test.mjs`
- 文档与记录：[native-spread.md](../native-spread.md)、[var-screener.md](../var-screener.md)、[frontend.md](../frontend.md)、[2026-12-02-native-spread-var-details.md](2026-12-02-native-spread-var-details.md)、本审查记录

三轮独立只读审查（每轮均新开独立只读 `research` 子代理，上下文与作者隔离；第 3 轮复核第 2 轮全部闭环且无新引入缺陷，最终结论 **`0 P0 / 0 P1 / 0 P2 / 0 P3`**，达到 R3 合并门槛）：

1. **第 1 轮（审查初始修复提交 `4b3d9de`）**：检出 **`0 P0 / 1 P1 / 2 P2 / 3 P3`**。
2. **第 2 轮（变基至 `626c82a` 并修第 1 轮问题后的 `71db820`）**：确认第 1 轮 `P1`（基线滞后）、`P3-3` 已闭环，`P2-1` / `P2-2` 仍检出 **`0 P0 / 1 P1 / 1 P2 / 2 P3`**。
3. **第 3 轮（关闭第 2 轮全部问题的 `d9918d6`）**：确认 `StatsRejectionError`、`reduceOnly` 容错、未上架/非加密跳过逻辑与 16 字符白名单对齐全部闭环，结论 **`通过（0 P0 / 0 P1 / 0 P2 / 0 P3）`**。

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1 P1 | 分支基于 `v0.151.0` 开发，未包含已发布的 `v0.151.1`（`a1e4b17` 切后台保值修复），会回退版本号与审查记录 | **已修**：变基至 `626c82a`（`v0.151.1`）之上，完整保留 `a1e4b17` 修复与审查记录，逃逸缺陷补记目标版本更新为 `v0.151.2` |
| R1 P2-1 | `variational.ts` `quote()`/`place()` 未核对 `loadStatsListing`；`details.ts` `readVarLeg()` 对 RWA/`swap` 仍发 `/api/funding/v2` 与 `/api/quotes/indicative` | **已修**：`quote()`/`place()` 接入 `loadStatsListing` 校验；`readVarLeg()` 先查 `readVarStatsEntry` 并在确认非加密/`swap`/未上架时跳过无效请求 |
| R1 P2-2 | 缺 `28800s`/`14400s` 完整开平仓、持仓途中周期切换平仓、`etf`/`index`/加密 `swap` 拒单与 `details` 4h/`stats` 回退单测 | **已修**：在 `test/native-spread.test.ts` 与 `test/native-spread-details.test.ts` 补齐全部场景及 `reduceOnly` L084 验证 |
| R1 P3-1..3 | `details.ts` 并行请求在 `varScreener: false` 时缺 `listing.fundingIntervalS` 兜底及取整不一致；`underlying` 长度（20 vs 16）；`VarScreenerPage` 缺 `modules.nativeSpread` 门控 | **已修**：统一 `intervalSecondsToHours()`；新增 `variationalBase()` 校验 `<= 16` 字符；`App.tsx` 与 `VarScreenerPage.tsx` 接入 `hasNativeSpread` |
| R2 P1 | `variational.ts` `place()` 中 `reduceOnly: true` 的 `isKnownInvalid` 用 `'目录格式无效'` 子串排除失败，遗漏 `'Var 公开统计接口格式无效（缺少 listings）'`，导致畸形 HTTP 200 目录阻断平仓减险单（L084） | **已修**：新增 `class StatsRejectionError extends ShapeError` 专用于非加密/`swap`/未上架拒绝，`place()` 改为 `error instanceof StatsRejectionError` 判断，畸形/HTTP 500 均不阻断 `reduceOnly: true` |
| R2 P2 | 缺 `stats` HTTP 200 `{ error }` 畸形响应的 `reduceOnly: true/false` 断言、`reduceOnly: true` 拒非加密/未上架断言及 `details` 跳过 `/api/me` 断言 | **已修**：在 `test/native-spread.test.ts` 与 `test/native-spread-details.test.ts` 补全全部边界与调用计数断言 |
| R2 P3-1..2 | `feed.ts` 与 `native-spread-form.ts` 缺 `symbol.length <= 16` 对齐；`details.ts` `readVarLeg()` 未区分「统计成功但未上架」与「统计读失败」 | **已修**：两处同步增加 `<= 16` 约束；`readVarLeg()` 记录 `statsReadOk`，确定未上架时直接跳过无效请求 |

独立审查确认无误的核心边界与兼容性：

- **合约标识与结算周期分离**：`cryptoInstrument()` 与传输白名单继续固定发送 `funding_interval_s: 3600`（`P-<SYMBOL>-USDC-3600`），真实资金费结算周期（1h/4h/8h）仅用于详情费率展示与换算；`catalogVersion` 不含 `fundingIntervalS`，在途持仓期间周期调整不影响减仓平仓。
- **L084 与默认拒绝**：`StatsRejectionError` 严格区分显式合约拒绝（非加密/`swap`/未上架，无论开仓或 `reduceOnly` 均拒单 `not-sent`）与瞬态/畸形公开统计失败（开仓拒单 `not-sent`，`reduceOnly: true` 放行减险）。
- **页面与保留性**：完整保留 `v0.151.1` Var token 切后台不收起修复；`VarScreenerPage` 按 `hasNativeSpread` 门控且 `<= 16` 字符与传输层一致。

已运行：

- **类型检查、构建与指纹检查**：
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过（作者与第 3 轮独立审查员均在最终源码 `d9918d6` 复核通过）。
  - `pnpm build:web`（`vite build --config web/vite.config.ts`）：通过（`built in 861ms`）。
  - `node deploy/component-digests.mjs .`：通过（未破坏组件隔离指纹；生成临时 `. *-sha256` 文件已清理）。
- **核心单元测试（Windows 本机，均在最终代码 `d9918d6` 上实测通过）**：
  - `node --test --test-reporter=dot test/native-spread.test.ts test/native-spread-details.test.ts test/var-screener.test.ts test/var-screener-page.test.ts web/test/native-spread-form.test.mjs web/test/native-spread-requests.test.mjs`：55/55 通过；
  - `node --test --test-reporter=dot --test-name-pattern="Var token 表单|beforeSave|remove|同钱包" test/monitor-variational.test.ts`：3/3 通过；
  - 第 3 轮独立审查员同步复跑 `test/{native-spread,native-spread-details,var-screener,var-screener-page,http,workspace-nav}.test.ts` 与 `web/test/native-spread-form.test.mjs`：70/70 全通过。
- **增量浏览器验收（`scripts/dev-var-screener.ts --port 4735`，`1280×800` 与 `390×844`）**：
  - `Var 标的筛选` 页面上 `BTC-PERP`（8h）、`ETH-PERP`（8h）、`ALT1-PERP`（4h）均展示原生跨所跳转入口，`MCD-PERP`/`XAU-SWAP` 保持隐藏；
  - 跳转 `#/native-spread/BTCUSDT/binance/variational` 后验证 `visibilitychange` 切后台保持 Var token 输入不清空、保存 token 后展示 `8h` 资金费周期与认证实时询价、填入 `0.05` 点击「预览双腿委托」成功渲染「手动开仓预览」与「确认双腿委托」，无 `28800s` 报错；
  - `1280×800` 与 `390×844` 两页全程 `overflowX: 0`、`badStyles: 0`、`pageErrors: []`、`nonExpectedConsoleErrors: []`、`badHttp: []`。

未运行：

- 真实 Variational（`omni.variational.io` + `vr-token`/`vr-ll-token`）与三所 CEX 账户在 4h/8h 加密永续上的实盘询价与下单/平仓。
- 全仓 `pnpm test`、`deploy/test-install.sh`、`deploy/test-platform-systemd.sh` 及 Linux 环境 POSIX `0o600`/进程锁测试（推送分支与主线后由 GitHub Actions Ubuntu CI 实测验收）。
