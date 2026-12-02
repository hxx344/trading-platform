# Var token 配置表单切后台自动消失修复审查

2026-12-02，R2（修复「原生跨所套利」`#/native-spread` 与「行情监控 → 原油」`#/monitor` 共用的 `VariationalSessionForm` 在用户切换浏览器标签页去复制 `vr-token` / `vr-ll-token` 时自动收起消失的问题：移除 `document` `visibilitychange` 触发的 `onClose()` 自动收起逻辑，保留保存成功、移除成功、手动收起/卸载及 `window` `pagehide` 离页时清空两个密码框和 `hasToken` 状态）。基线 `e09e5b2`（`v0.151.0`），目标发布 `v0.151.1`，回滚版本 **`v0.151.0`**（仅调整前端共享表单组件生命周期与说明文档，无后端接口、数据库或配置格式改动，可直接无损回退）。

范围（相对 `e09e5b2` / `origin/main`）：

- 前端共享组件：`web/src/MonitorVariationalSession.tsx`
- 文档与审查记录：`docs/frontend.md`、`docs/reviews/2026-12-02-var-token-visibility-fix.md`

独立只读审查（新开隔离上下文 `research` 子代理，未提供作者结论）：结论为 **`0 P0 / 0 P1 / 0 P2 / 1 P3`**，达到 R2 合并门槛。

已核实的核心内容：

- **根因与同源入口（D2 / D7）**：核查全仓 `web/` 中全部 `VariationalSessionForm` 调用点（仅 `web/src/MonitorExchanges.tsx` 与 `web/src/NativeSpreadPage.tsx`）以及 `App.tsx`、`live-resource.ts`，确认无第二处切后台自动收起路径；`desk` 与 `/api/shell` 在 `document.hidden === true` 暂停轮询时保留既有快照数据，不触发父组件卸载或条件隐藏。
- **生命周期与对称清理（D2 / D3）**：`window.addEventListener('pagehide', clearFields)` 与 cleanup 中 `window.removeEventListener('pagehide', clearFields)` 对称配对，卸载中止在途 `AbortController`；`reload` / `save` / `refreshNow` / `removeToken` 守卫与失败提示保持原有语义。
- **安全边界（D4）**：`vr-token` 与 `vr-ll-token` 保持非受控密码框（`autoComplete="new-password"`），不进 React state、存储、日志或 URL；保存成功、移除成功、手动收起/卸载与 `pagehide` 均清空输入。
- **文档与回滚（D5 / D7）**：`docs/frontend.md` 两处描述与实际行为一致，回滚版本 `v0.151.0` 成立。

P3 建议处理：

1. `[P3] web/src/MonitorVariationalSession.tsx:114-119`：effect cleanup 在清空两个 DOM 密码框时未同步调用 `setHasToken(false)`，若未来调用方在表单挂载状态下动态替换 `endpoints` 可能导致按钮启用态短暂不同步（当前两处调用方均为静态常量）。**已修**：cleanup 直接调用 `clearFields()` 使状态与 DOM 清空对称，并在最终源码落盘后重跑全部类型检查、构建、定向单测与双入口浏览器复验。

已运行（最终代码落盘后实测通过）：

- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过。
- `pnpm build:web`（`vite build --config web/vite.config.ts`）：通过。
- 定向单测：`node --test --test-reporter=dot --test-name-pattern="Var token 表单|beforeSave|remove|同钱包" test/monitor-variational.test.ts`（3 项通过）与 `node --test --test-reporter=dot web/test/native-spread-form.test.mjs web/test/native-spread-requests.test.mjs`（11 项通过）。
- 双入口双视口浏览器验收（`scripts/dev-var-screener.ts --port 4736` 与 `scripts/dev-monitor.ts --port 4737`，本地无头 Chrome `1280×800` 与 `390×844`）：切至第二标签页并派发 `document.hidden = true` / `visibilitychange` 跨越轮询间隔后切回，两处表单均保持展开且已填密码框内容完整保留；`pagehide` 清空输入并禁用保存；保存成功清空输入；监控页手动收起后焦点回归触发按钮；零 `pageerror`、零 CSP 错误、零业务 HTTP 错误（排除 dev 预览未挂载全局路由 404）、零非图表内联 `style=`、零整页横向溢出（`htmlOverflow: 0`, `bodyOverflow: 0`）。

未运行：

- 全仓 `pnpm test`、Linux 安装脚本 `deploy/test-install.sh`、真实 `systemd` 验收与 Linux POSIX 权限测试（Windows 本地跳过，交由分支与主线 GitHub Actions Ubuntu CI 实测验收）。
