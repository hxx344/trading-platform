# 到期后重新打开登录页

2026-12-30，R3。功能基线 `48a5c7fe..9b6fbe1b`，回滚到有完整签名附件的 [v0.424.1](https://github.com/hxx344/trading-platform/releases/tag/v0.424.1)。控制面、执行器和页面随版本回退，无配置或数据迁移。

## 复现与影响

- 原版在首页获准后、脚本请求前使会话失效，1280 和 390 两个视口都得到首页 200、脚本 401、页面正文为空。新版保留「重新登录」链接，可以打开 `/login`。正常加载由 React 替换提示。
- 模拟执行器将首页响应延后 1.5 秒。本机就绪检查返回匹配的版本、地址、端口和密码表单标记，浏览器不带本端口会话。旧版两次从打开到密码框可见为 1533 / 1528 毫秒，新版为 44 / 88 毫秒，后者没有向执行器请求首页。这是一轮本地替身对照，不能推算线上延迟。
- 旧版在无额外延迟、携带已失效 Cookie 时也能直接返回密码框。空闲到期后浏览器仍可能携带 Cookie，此时新版也等执行器确认。HTML 导航的登录表单以 200 返回，消除中间层替换 401 正文的风险。无法据此断定用户现场存在这样的中间层。

## 固定差异审查

自审和隔离上下文的高深度只读首审按 D1–D7 完成，独立审查未发现 P0–P3。范围包括 `src/control/main.ts`、`src/http.ts`、`src/http-public.ts`、`src/login-{limits,page,password}.ts`、`web/index.html`、控制面与私有套接字测试、会话浏览器测试以及模块索引、执行器、前端和安全文档。

Codex Security 的差异扫描入口未能识别工作树，没有生成托管扫描报告。Windows 原生 Git 和插件本地辅助程序核实了 HEAD 与全部 14 个文件。改用同插件的固定补丁风险审查，`git diff --binary --full-index` 的 SHA-256 为 `e6fb8445ed3434c60af653568fea53e7ccd78b77f18e07c4e8e9bea4367ef908`，`validate-patch-risk-assessment` 通过。共享登录入口影响高，已核实的改动回归风险低，Linux 仍需正式发布门禁。

- 复核 Host 和端口、同名 Cookie、只读令牌、缺少或过期的提示、就绪响应乱序和私有头清理。短时标记只允许展示公共密码表单。无 Cookie 的请求不能由此获取应用、会话或账户信息，传入的标记不能取代私有应答。
- 带本端口 Cookie 仍逐次核验。未登录的资源和接口拒绝访问。密码登录只向原路径提交一次，凭据、限速和 2FA 检查仍由执行器负责。控制面不缓存登录结果，密码配置改动到重新确认之间可能短暂显示原表单。

## 验收

- Windows 原生 `pnpm build:web`、`pnpm check`、`git diff --check` 通过。首轮检查发现测试用的 `Promise.withResolvers` 超出项目 TS 库范围，改为已有的 Promise 写法，复跑对应乱序用例和检查通过。
- `node --test` 定向通过 45 项。覆盖 `test/control-transport.test.ts`、`test/execution-socket.test.ts`、`test/login.test.ts`、`test/sessions.test.ts` 的适用用例，以及 `test/security-audit.test.ts` 中密码登录、同源、限速、2FA 和只读令牌相关的 4 项。文件属主、0600 权限及 Linux 配置指纹由 CI 验证。
- `node --test` 运行 `web/browser/{session,loading,security-audit}.test.mjs`，共 21 项通过。另用生产页面包、控制面、本机私有管道和替身执行器走通两个视口的无 Cookie、过期 Cookie、密码提交、登录后读数据、加载中失效与重新登录。截图核对无横向溢出，未捕获 CSP 违规或未处理页面异常。
- 未连接真实服务器、交易所或实盘账户，未运行 WSL。完整 Linux 回归、systemd 及签名附件核验交由正式发布流程。
