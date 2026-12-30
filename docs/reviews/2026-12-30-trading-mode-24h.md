# 24 小时持久交易模式、覆盖调杠杆与策略参数及顶栏锁定（2026-12-30）

## 范围与回滚

R3，功能基线 `012c67e4..f15eb3d2`（原独立审查固定基线 `3f6e4a7a..444525a4`），审查修复增量 `f15eb3d2..95f10cbf`（原增量 `444525a4..736f9a8b`，零冲突变基至 `v0.429.2`）。涉及：
- 后端安全与 HTTP 宿主：`src/security/{types,update-grants,step-up-scope,step-up,http,write-route-policy}.ts`、`src/service/security-wiring.ts`、`src/module-routes.ts`、`src/http.ts`、`src/http-public.ts`、`src/shell-view.ts`
- 前端：`web/src/shared/{trading-mode-state.ts,TradingModeTopbar.tsx,step-up-client.ts,StepUpModal.tsx}`（移除 `trading-activity.ts`）、`web/src/{api.ts,App.tsx,TerminalShell.tsx,shell.css}`、`web/src/settings/{SecuritySettingsPanel.tsx,security-audit-form.ts}`
- 测试与文档：`test/{security-audit,native-rule-control,exdiv-bitget-koru-wiring,control-transport}.test.ts`、`web/test/api.test.mjs`、`web/browser/security-audit.test.mjs`、`docs/{security-audit,module-index,frontend}.md`

回滚基线为已核实完整签名附件的正式版 [v0.429.2](https://github.com/hxx344/trading-platform/releases/tag/v0.429.2)（亦兼容回滚至 `v0.429.1`；无 `config.json` 或业务状态库迁移；回滚后旧版忽略新增 `trading_grants` 表，自动恢复原 6 小时内存交易模式）。

## 独立审查与增量复核

采用独立只读规划、作者自审、上下文隔离的后端安全与前端安全两路高深度首审（`origin/main..444525a4`），以及独立增量复审（`444525a4..736f9a8b`）。首审发现 P0 0 项、P1 6 项、P2 5 项、P3 3 项，均在 `736f9a8b` 闭环并经独立增量复审确认通过（P0/P1/P2/P3 清零）。

| 编号 | 级别 | 触发与影响 | 处置与回归证据 |
| --- | --- | --- | --- |
| P1-B1 | P1 | `POST /api/security/trading-mode/exit` 在安全库删表失败时跳过清除 `_trade` Cookie 并返裸 500，重启后交易模式可能静默复活 | `src/security/http.ts` 改为先无条件清 `_trade` Cookie 再吊销并显式抛 `500 trading_mode_exit_not_persisted`；`test/security-audit.test.ts` 新增 `P1-B1` HTTP + `BEFORE DELETE` 回归用例 |
| P1-B2 | P1 | 交易模式满 24 小时自然到期时 `checkTradingGrant` 误调 `clearSessionVolatile`，清空同会话未到期 `risk`/`standard` 令牌并中断在途异步验证 | `src/security/update-grants.ts` 新增 `PersistentGrantCheck` 区分 `expired`/`mismatch`/`revoked`，`src/security/step-up.ts` 仅在失配或撤销时清同会话短时令牌；`test/security-audit.test.ts` 新增 `P1-B2` 回归用例 |
| P1-F1 | P1 | 无登录密码仅开启 2FA 时，设置页被 `localStorage['tp:stepup-method:v1']='password'` 阻断导致固定报错 `400 step_up_no_password` | `web/src/settings/SecuritySettingsPanel.tsx` 按 `totp.enabled` 与 `hasPassword` 派生 `effectiveStepUpMode` 与 `useTotp` 且单因子不覆盖偏好；`web/browser/security-audit.test.mjs` 新增 1280/390 双视口 `P1-F1` 回归用例 |
| P1-F2 | P1 | 顶栏一键锁定遇非 401 失败（500/离线/超时）静默吞错 | `web/src/shared/TradingModeTopbar.tsx` 接入 `useDialogGuard().alert(...)` 弹出「锁定交易模式失败」提示；`web/browser/security-audit.test.mjs` 双视口 CrossEx 用例拦截 500 验收告警、保持态与重试闭环 |
| P1-F3 | P1 | 顶栏乐观 `override` 使用墙钟 `receivedAt >= atMs` 存在同毫秒/时钟回拨竞态与 `remote` 未清除 | `web/src/shared/TradingModeTopbar.tsx` 改为 `statusRes.data !== override.baseData` 引用判新，`remote` 直接清 `override`，自然到期触发 `onLocalExpire` 及时释放 60 秒定时器 |
| P1-F4 | P1 | `api.ts` 在 `StepUpModal` 等待前采集 `tradingRevAtStart`，导致策略/2FA 变更重放成功时遇并发跨标签事件漏广播清除 | `web/src/api.ts` 将 `attemptRev` 下沉至 `sendOnce`，登出与策略/2FA 变更成功后直接 `notifyTradingModeCleared()`，并处理 `trading_mode_exit_not_persisted`；`web/test/api.test.mjs` 新增 `P1-F4` 回归用例 |
| P2-B1 | P2 | 登出与重登换会话未同步下发 `_trade` 与 `_update` 的 `Max-Age=0` 清除头 | `src/http.ts`、`src/http-public.ts` 同步多值 `Set-Cookie` 清除；`test/security-audit.test.ts`（`P1-B1`）与 `test/http.test.ts` 验证 |
| P2-B2 | P2 | 后端测试 `session-a` 明文弱断言及 `/api/shell security`、128 LRU、`totp.json` 损坏、策略切换拒删与 404 覆盖缺口 | `test/security-audit.test.ts` 修正明文断言、清理过期注释并补齐 `P2-B2` 用例 |
| P2-F1 | P2 | `web/test/api.test.mjs` 跨实例状态污染及未使用导出 `captureTradingModeExit` | 移除 `captureTradingModeExit`，修复实例隔离并补齐 `api()` 撤销不复发旧 `standard` 令牌实测 |
| P2-F2 | P2 | 设置页隐藏 `startTrading` 复选框后未重置勾选态 | `web/src/settings/SecuritySettingsPanel.tsx` 派生 `willStartTrading` 并在 `hasTradingGrant` 为真时重置 |
| P2-B3/F3 | P2 | `docs/security-audit.md` 影响面与第 2.1/2.3 节接口契约未同步 | 同步补充 `TradingModeTopbar.tsx`、`trading_grants` 与最新接口契约，移除已删 `trading-mode/activity` 与 `tradingSetup` |
| P3 | P3 | `advanceUpdateFactorEpoch` 文案泛化、`ActiveTradingPill` 到期释放定时器与去重刷新、移动端锁定热区偏小 | 分别在 `src/security/step-up.ts`、`web/src/shared/TradingModeTopbar.tsx`、`web/src/shell.css`（`26×24`）一并收口 |

## 验证

在 Windows 原生 Node 24.22.1（未运行 WSL、实盘接口与服务器部署）完成本地验证，完整 Linux 分片、POSIX 权限与安装/systemd 由 `quality:preflight` 与正式发布 CI 核验：
- `pnpm check`（TS 编译 + 14 项架构基线 + 3 项契约）、`pnpm lint:ts`（1474 生产 / 715 测试文件，0 违规）、`pnpm build:web`、`git diff --check` 全部通过。
- 定向后端与前端单测全绿：`test/security-audit.test.ts`（42 项）、`test/http.test.ts`、`test/control-transport.test.ts`、`test/control-update.test.ts`、`test/native-rule-control.test.ts`、`test/exdiv-bitget-koru-wiring.test.ts`、`test/loss-breaker.test.ts`、`test/web.test.ts`（13 项 Windows 适用用例）、`web/test/api.test.mjs`、`web/test/{crossex-write,audit-web-core-trade-fixes,trade-request-client,domain-trade-requests,dex-trade-requests}.test.*` 均通过。
- 双视口浏览器验收（1280×800 与 390×844）：`web/browser/security-audit.test.mjs`（11/11）、`web/browser/overview.test.mjs`（5/5）、`web/browser/loading.test.mjs`（3/3）均通过，零横向溢出、零内联样式、零 CSP/控制台错误。

~~~quality
{
  "reviewed": "95f10cbf",
  "findings": [
    {"id":"tm-b1","severity":"P1","cause":"step-up-exit-cookie-persistence","file":"test/security-audit.test.ts","title":"P1-B1: 交易模式退出遇安全库删除失败仍先清 _trade Cookie 并显式报错，登出与重登同步清持久 Cookie"},
    {"id":"tm-b2","severity":"P1","cause":"step-up-expiry-session-eviction","file":"test/security-audit.test.ts","title":"P1-B2: 交易模式 24 小时自然到期不误杀同会话 risk/standard 令牌与在途异步校验"},
    {"id":"tm-f4","severity":"P1","cause":"step-up-stale-sync-revision","file":"web/test/api.test.mjs","title":"P1-F4: 策略/2FA 变更经弹窗等待且期间收到跨标签同步后，成功重放仍广播清除交易模式；退出并发重开不误清"}
  ]
}
~~~
