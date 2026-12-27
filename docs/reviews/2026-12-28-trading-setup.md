# 交易、杠杆和策略参数一起验证（2026-12-28）

## 范围与回滚

R3，固定功能差异 `018fd29b..45b25f49`，增量复核 `45b25f49..11e66d56`。涉及 `src/security/` 下的 `http.ts`、`step-up-scope.ts`、`step-up.ts` 和 `types.ts`，前端 `api.ts`、`shared/step-up-client.ts`、`shared/StepUpModal.tsx`、`shared/step-up-modal.css` 和 `settings/SecuritySettingsPanel.tsx`，对应的安全测试、请求测试和 CrossEx 浏览器替身，以及[模块文档](../security-audit.md)与索引。

保留原校验时限与单项入口。组合仅由用户主动勾选，服务端按实际操作重新判定，每次业务操作仍需确认。没有配置或数据库迁移。核清在途操作后可回滚至已核实正式版 [v0.396.0](https://github.com/hxx344/trading-platform/releases/tag/v0.396.0)，该版八项附件齐全。回滚重启后短时令牌失效，恢复原分档验证。

## 验证

在 Windows 原生 Node 24.22.1 上使用隔离安全库、替身账户和构建包。

- `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 和 `git diff --check` 通过。
- `node --test test/security-audit.test.ts web/test/api.test.mjs web/test/crossex-write.test.mjs web/test/audit-web-core-trade-fixes.test.ts web/test/trade-request-client.test.mjs web/test/domain-trade-requests.test.mjs web/test/dex-trade-requests.test.mjs` 首审前共 99 项通过。覆盖单次动态码、防重用、原档验证、错会话及错用途、独立到期、撤销与迟到响应、旧令牌拒绝后的重试、畸形响应与脱敏。
- `node --test web/browser/security-audit.test.mjs` 9 项通过。Playwright 在 1280×800 和 390×844 下从调杠杆开始，确认一次验证、交易启动、暂停和修改参数，核对调杠杆请求原编号、三类令牌分离、保存后仍暂停、刷新后重验与取消不提交。两种宽度无横向溢出或 CSP 报错。首轮测试在折叠状态等待账户详情超时，改为先展开面板再断言。另跑 `node --test --test-name-pattern StepUpModal web/browser/overview.test.mjs` 1 项通过，覆盖急停弹窗和分包加载失败。
- 未运行 WSL、实盘、真实服务或部署。全量与 Linux 验收由正式提交的 CI 把关。

## 独立审查和增量复核

完成独立只读规划和作者自审后，两个隔离上下文的审查者分别按 R3 核对服务端鉴权和页面请求。后端按 Codex Security 固定差异风险评估核对登录会话、只读拒绝、验证因子与撤销、分级、时限及直接分派路径。前端核对默认选择、弹窗合并、凭据缓存、请求编号、取消、错误与迟到响应。首审 P0、P1 均为 0。以下两项 P2 和一项 P3 均在 `11e66d56` 处理。

| 编号 | 触发和影响 | 处置与证据 |
| --- | --- | --- |
| P2-W1 | 单独验证策略沿用原管理档，只写“同类操作”无法说明也适用于管理凭据 | `StepUpModal.tsx` 区分单项和组合范围。双视口用例在刷新后修改策略，检查勾选前后的提示。 |
| P2-W2 | 组合校验同时开启交易模式时，若回包缺项，提前设置成功标记可能让另一笔迟到的挑战自动重试 | `api.ts` 的 `acceptTradingSetup` 先确认弹窗编号和三项结果，再更新成功标记。弹窗只在接受结果后启用活动上报。`web/test/api.test.mjs` 同时覆盖缺项与正常返回的迟到挑战，手机替身检查缺项时没有活动标记且原任务未变。 |
| P3-B1 | 文档可能让人误以为原油规则修改已注册编号路由 | 说明原油规则更新仍用直连。另核对 Bitget 四腿配置包含派息条款，保留保存后勾选核实、未变条款及快照时间检查，补入界面和文档。 |

复核由新的只读审查者核对增量、直接调用和对应测试。上述问题均闭环，未遗留 P0、P1、P2。修正过程中类型检查发现请求层直接依赖浏览器事件，已将活动上报放回弹窗。最终重跑 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、上述 6 个前端测试文件（60 项）和 10 项浏览器测试，均通过。复用未改动的后端安全测试 40 项，定向测试去重共 100 项。
