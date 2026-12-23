# 交易模式与高危操作分级审查（2026-12-23）

## 范围

R3，固定基线 `23b66f7a..77c55adb`，修正区间 `77c55adb..04a72a76` 与 `04a72a76..c2f6d4e1`。涉及 `src/security/` 的策略和状态、HTTP 宿主、控制面与模块契约，前端请求、全局弹窗、设置及活动上报，定向测试与模块文档。设计见[安全加固](../security-audit.md)。不改交易执行器、原号核对与实盘确认，不启用真实账户。

采用独立只读规划、作者自审、隔离上下文的后端及前端两路独立首审。复核仅检查增量、直接调用方和对应测试。回滚至已核实有正式附件的 `v0.362.0`，先核清在途交易。没有持久化结构变更，重启即清除分级授权。

## 独立审查处理

| 编号 | 触发与影响 | 修正与证据 |
| --- | --- | --- |
| P0-B1 | CrossEx 控制入口混合日常操作与人工结清，按路径放宽会扩大权限 | `src/http.ts` 与 `step-up-scope.ts` 按同一份请求体识别暂停、停止、继续及继续补对冲，其余动作须短验。安全套件的直连和版本化控制测试检查原编号、未知动作、人工交接和错误编号 |
| P1-B2 | 提交验证表单期间退出或改策略，迟到的验证可能恢复授权 | `src/security/http.ts` 读表单前登记，`step-up.ts` 同时撤销读取和异步核验。延后表单读取及异步验因子测试均覆盖会话和全局撤销 |
| P1-B3 | 回拨系统时间可能延长空闲和绝对期限 | `step-up.ts` 同时采用系统与单调时钟，活动只取一次判定时刻。双时钟覆盖 30 分钟空闲、配额与 6 小时硬上限 |
| P1-W1 | 旧活动响应或退出回执可能停止新一轮上报 | `trading-activity.ts` 按每次启用的非凭据标记区分，双视口延迟旧活动响应检查新标记。首次增量复核发现设置页的退出回执也需同样处理，`captureTradingExit` 在发起请求前记录标记，桌面端测试正常退出、手机端模拟另一页重开 |
| P2-W2 | 设置页验证输入错误误报登录过期 | `SecuritySettingsPanel.tsx` 单独处理 `step_up_failed`，双视口检查错误、清空输入与重试 |
| P2-W3 | 成功开启模式前发出的并发请求迟到后重复弹窗 | `api.ts` 识别本页新验证，只允许同档请求按原号交服务端复核一次。`web/test/api.test.mjs` 同时验证交接仍需短验 |
| P2-W4 | 文档对拒绝后编号保留的承诺过宽 | `docs/security-audit.md` 区分成功后自动重放与拒绝后重新操作，后者按模块既有规则处理 |

两轮增量独立复核完成。首轮确认 B1–B3、W2–W4 闭环，第二轮确认 W1 剩余退出场景闭环。P0、P1、P2 无遗留。多标签迟到响应通过受控网络响应和共享标记模拟，未使用两个真实标签页。

## 验证

Windows 原生、Node 24.22.1。两次修正后 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 均通过。

- `node --test --test-concurrency=3 test/security-audit.test.ts test/control-transport.test.ts test/global-risk.test.ts web/test/api.test.mjs web/test/audit-web-core-trade-fixes.test.ts web/test/crossex-write.test.mjs web/test/dex-trade-requests.test.mjs web/test/domain-trade-requests.test.mjs web/test/trade-request-client.test.mjs web/test/native-venue-account.test.mjs` 146 项通过。
- `node --test --test-skip-pattern="页面文件：缺失、内联脚本或样式" test/web.test.ts` 13 项通过。首轮全文件测试中 `test/web.test.ts:51` 调用 `symlinkSync` 被 Windows 以 `EPERM` 拒绝。仅本地过滤这一项，原测试不变，由正式发布的 Linux CI 全量核验。
- `node --test --test-timeout=60000 web/browser/security-audit.test.mjs` 5 项及 `node --test --test-name-pattern="StepUpModal" web/browser/overview.test.mjs` 1 项通过。使用构建包和替身服务，核对 1280、390 像素界面、刷新延续、无操作锁定、主动退出、重试原号、加载失败和 CSP。
- 最后一轮只改退出回执和负例矩阵，重跑安全设置与全局弹窗 5 项、`node --test --test-name-pattern="CrossEx 任务控制按动作分级" test/security-audit.test.ts` 1 项，均通过。上面的 159 项定向测试和 6 项浏览器测试按场景去重，未受影响的结果复用前一轮。
- 未运行 WSL、实盘、真实交易所、服务器部署。浏览器凭证表示当前浏览器配置文件，不能断言硬件身份。人工活动从可见且有焦点的页面按事件节流上报，断网不补报。
