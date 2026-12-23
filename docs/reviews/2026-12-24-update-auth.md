# 系统更新二次校验审查（2026-12-24）

## 范围和回滚

按 R3 审查 `155f0a6e..31ff3476`，增量复核 `31ff3476..8ecabba5` 和 `8ecabba5..c940d1e2`。涉及 `src/security/` 的操作分类、签发、更新授权表与因子标记，`src/http.ts`、`src/module-routes.ts` 和 `src/service/security-wiring.ts` 的浏览器证明及生命周期。页面改动限更新确认区、二次校验弹窗和安全设置，另有两份模块文档与三个测试文件。

核清在途更新后可回滚至 v0.369.1，已确认正式发布且八项附件齐全。旧版本忽略新增的 `update_grants` 表并恢复原有 5 分钟校验，登录会话和交易数据格式不变。

## 授权和页面行为

- 只有 `POST /api/update/apply` 使用 `update`。检查更新、凭据、日常交易和杠杆验证互不借用更新授权。确认区和验证弹窗显示「系统版本更新与服务重启」，每次都需确认目标版本。
- 到期时间从成功验证时起算，不随更新续期。浏览器以 HttpOnly、SameSite=Strict、限定路径的 Cookie 提供证明，服务端核对会话、浏览器、因子及策略。更新证明不写入响应正文或页面存储。正常重启按原到期时间恢复，进程内同时核对单调时钟。
- 使用临时安全库和替身服务覆盖到期前 1 毫秒、到期时刻、刷新、正常重启、时钟回拨、撤销和异步签发交错、切换会话或浏览器、重置恢复码、移除因子、写库失败、取消不派发。控制面验证交接前拒绝未验证请求，核对通过后保留原目标版本。

## 本地验证

Windows 原生 Node 24.22.1，未使用 WSL。以下检查已通过。

- `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --check`。
- `node --test` 运行 `test/security-audit.test.ts`、`test/control-update.test.ts`、`test/update.test.ts`、`test/update-view.test.ts`、`test/sessions.test.ts`、`test/architecture.test.ts` 和 `web/test/api.test.mjs` 的 90 项适用场景。另跑 `test/http.test.ts` 与 `test/control-transport.test.ts` 的 20 项会话和转发相关场景。
- `node --test web/browser/security-audit.test.mjs web/browser/resource.test.mjs` 共 10 项。Playwright 在 1280×800、390×844 验证弹窗、取消、确认和刷新复用，未见横向溢出或 CSP 报错。
- 首轮扩展测试的 5 项依赖 POSIX 权限位、符号链接权限或 `process.getuid()`，Windows 本地失败后按名称排除，交由正式发布的 Linux CI 全量执行。未运行真实服务、更新服务器或连接实盘。

## 独立审查和修复

- 首审与增量复核使用相互隔离的只读审查者，按 Codex Security 变更风险评估核对固定差异、直接调用点和相关测试。首审记录 P1 一项，P0 与 P2 均为零。
- P1 涉及因子或策略已生效后，旧更新授权清理失败会中断响应，可能丢失仅显示一次的新恢复码。`8ecabba5` 分离已生效的策略变更与后续清理，先撤销内存授权，启动时只加载策略与有效期均符合的记录。清理失败记录警告，仍返回已生效的结果。
- 用 SQLite 拒删触发器制造故障。重置接口返回 8 个新恢复码，核验其中一枚成功，状态页仍可读取。残留记录在原进程和重启后均不能授权更新。策略在同一毫秒再次保存也会改变授权标记。
- 两次修复后均重跑 `pnpm check`、`pnpm lint:ts`、`node --test test/security-audit.test.ts test/control-update.test.ts`（33 项）和 `node --test web/browser/security-audit.test.mjs`（7 项），全部通过。页面代码未再改动，复用构建和其余不受影响的检查。
- 首次增量复核发现 P1 一项。若旧行无法删除，先启用再关闭两步验证会让因子与策略回到原值。`c940d1e2` 在绑定、关闭和重置恢复码即将写入时，先持久更新授权标记。常规验证码消费不改标记。模拟旧记录持续无法删除、切换回相同设置再重启，原更新验证失效。标记写入失败时关闭操作受阻，原有两步验证保留。
- 第二次增量复核确认三处因子变更、常规验证码消费、拒删及重启场景已闭环。最终未决 P0、P1、P2 均为零。
