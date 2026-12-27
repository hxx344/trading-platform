# 原生跨所切回站内标签保留委托草稿

2026-12-28，R2。基线 `2f4cc040`，功能提交 `f7a405ea`，修复 `0ee3cdba`，测试补充 `8e6c8e51`。可退回已发布的 `v0.398.1`，无配置、协议或数据迁移。

## 范围与复现

在 `#/native-spread` 选 ETH、交换方向、填每腿数量 `0.0370` 和保护 `17` bp，打开日志后点原标签。原版重新挂载表单，数量实际为空。修复后恢复原输入，多腿为 Bybit、空腿为 Binance，详情使用相同的合约和方向。

- `web/src/App.tsx`、`TerminalShell.tsx` 和 `native-spread/{native-tab-draft.ts,NativeSpreadPage.tsx}` 区分标签切回和显式导入，内存中保留一份表单。账户状态返回后选用草稿或默认值。没有复用预览、延长报价时效、保留后台订阅或改变原请求核对。
- `native-spread/{NativeAccountsPage,NativeVenueAccount}.tsx`、`monitor/MonitorVariationalSession.tsx` 和 `funding-arb/FundingArbPortfolio.tsx` 处理切页期间的失效。没有改写凭据、鉴权、账户绑定、交易执行或服务端接口。
- 对照 [模块说明](../native-spread.md)、[前端规则](../frontend.md)、[模块索引](../module-index.md) 及下列三份修改的浏览器测试。工作台没有独立原生跨所页，沿用现有交易工作区和样式。

## 自审和独立复核

独立只读首审 `2f4cc040..f7a405ea`，按 D1–D7 核对初始化、来源优先级、权限和账户变化、预览隔离、关闭清理及失败断言。对固定差异及直接相关路径核查交易边界。首审 P0 为 0，P1 和 P2 各 1 项。

- P1-1 保存账户后等不到回执就切回，成功回调不会执行。旧草稿会在账户显示信息未变时恢复。OKX 和 Variational 两个挂起用例均复现旧值 `0.075`。`0ee3cdba` 在表单校验通过或确认移除后、调用写入前同步清空。Hyperliquid 复用同一账户卡片。取消移除、普通读取、同账户续期不触发清理。
- P2-1 在交易账户或持仓与分配页读原生状态被拒绝，原委托页已卸载，返回可见旧量 `0.031` 和 `9.9`。`0ee3cdba` 让两处订阅同步处理失权。上述四例在基线均失败，修复后均通过。
- 新审查者增量核对 `f7a405ea..0ee3cdba`，上述两项关闭。新增一项 P2，原保存再移除测试无法单独证明移除时清空。`8e6c8e51` 补测 OKX 和 Variational，直接从配置完成的账户出发，取消移除保留 `0.082`，确认后挂起回执，切回数量为空。
- 独立增量复审 `0ee3cdba..8e6c8e51` 确认两项断言均独立覆盖移除分支，最后一项 P2 关闭。未决 P0、P1、P2 均为 0。

## 验证记录

Windows 原生 Node 24.22.1、pnpm 11.25.0、Chrome，使用隔离 HTTP 替身和生产构建。

- `pnpm check`、`pnpm build:web`、`git diff --check` 通过。
- `node --test --test-skip-pattern="^页面文件：缺失、内联脚本或样式" web/test/native-spread-form.test.mjs web/test/native-spread-requests.test.mjs web/test/funding-arb-portfolio.test.mjs test/workspace-nav.test.ts web/test/live-resource.test.mjs test/web.test.ts web/test/native-hyperliquid.test.mjs web/test/native-venue-account.test.mjs test/asset-shared-variational.test.ts` 86 通过。`node --test --test-name-pattern="^页面：Var token|^接口：状态与保存|^Var 交易会话：同一修订" test/monitor-variational.test.ts` 3 通过。
- `node --test --test-concurrency=2 web/browser/native-spread-timed.test.mjs web/browser/native-accounts.test.mjs web/browser/funding-arb-portfolio.test.mjs web/browser/sidebar.test.mjs` 25 通过。只补测试后重跑 `node --test --test-timeout=25000 web/browser/native-accounts.test.mjs`，14 通过，替换此前该文件的 12 项，四文件合计覆盖 27 项。
- 1280 与 390 宽度查看截图，未见页面横向溢出或 CSP 异常。覆盖未填完的价差、梯度、分时、自动资金费、迟到读取、标签按钮和中键关闭、重载、新组合优先、恢复不发交易和预览请求、旧预览撤销和原号核对。另在 390 宽度模拟浏览器隐藏再恢复，三次使用底部菜单往返，核对数量、方向、无 POST 和输入不进网址或浏览器存储。
- 本机扩展回归遇到 Windows 创建符号链接 `EPERM` 和 POSIX `0600` 文件权限断言不适用，保留原测试，由主线 Linux CI 覆盖。未用 WSL，未接入真实账户或部署服务器。

脱敏显示无法识别其他终端换入相同尾号和模式的账户。草稿不提供任何执行授权，返回后仍需按当前账户重新预览、确认。
