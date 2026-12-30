# 原生跨所交易工作台审查（2026-12-31，R2）

范围为 `259a81b4..8dded3dc`。在 [原生跨所页面](../native-spread.md#原生跨所交易工作台2026-12-31r2)重排行情、委托与账户信息，新增持仓和规则速查。回滚可使用 [v0.432.1](https://github.com/hxx344/trading-platform/releases/tag/v0.432.1)，无需迁移数据。

- 页面涉及 `web/src/native-spread/` 下的 `NativeSpreadPage.tsx`、`NativeSpreadDetails.tsx`、`NativeWorkbench.tsx`、`native-desk.css`、`native-spread.css`。
- 回归涉及 `web/browser/` 下的 `native-spread-timed.test.mjs` 和 `native-spread-chart.test.mjs`。

## 自审与独立复审

自审核对了两腿方向、报价来源和时效、跨币提醒、毛价差与净资金费差口径、持仓未同步与待核状态。速查只定位原明细，保留显式带入、预览过期和按原号核对。未改请求、轮询、权限、执行器或共享契约。

每轮由未继承作者对话的新审查者只读核查。三轮均无 P0、P1，两项 P2 已修复。

| 审查区间 | 结果 |
| --- | --- |
| `259a81b4..deb3e11e` | P2-1 首屏把 Variational 询价标为买一、卖一，缺少数量和回落来源。修前用例无法找到认证探测量。 |
| `deb3e11e..da75a622` | P2-1 关闭。`NativeSpreadDetails.tsx` 依据报价类型显示探测量、指定量或公开档位，认证失败回落显示「仅供参考」。发现 P2-2，公开 OLP 深度表仍标买一、卖一。 |
| `da75a622..8dded3dc` | P2-2 关闭。修前表头断言读到「买一 (USDC)」「卖一 (USDC)」。修后表头与首屏一致，普通订单簿保持原标识。未发现新增问题。 |

两项修复由 `native-spread-chart.test.mjs` 的「Var 股票认证探测量、输入防抖与双向报价只显示当前量，不请求小时线」覆盖。用例先等本次认证失败提示出现，再核对公开报价来源、五列表头、图表等待状态和 OKX 的买一、卖一，避免旧响应误通过。

## 验收

- Windows 原生执行 `pnpm quality:plan`、`pnpm check`、`pnpm lint:ts`、`pnpm quality:test`（8 个文件，64 项通过）和 `pnpm build:web`。本批为单模块快线。
- 浏览器用本地替身运行 `node --test --test-concurrency=2 --test-timeout=90000`，覆盖 `web/browser/` 下的 `native-spread-timed`、`native-spread-chart`、`native-accounts`、`native-rule-control`、`native-single` 和 `funding-arb-portfolio` 六个 `.test.mjs` 文件，34 项通过。
- 1280、1000、390、320 像素宽核对布局和横向溢出。覆盖无记录两栏、速查筛选与定位、预览跨屏、过期快照、断网恢复及切换站内标签时的委托草稿。
- 两次修复均重跑 `pnpm check`、`pnpm lint:ts` 和 `pnpm build:web`。第一次重跑原生图表和分时浏览器 14 项，第二次重跑图表 3 项并单独复跑 Variational 用例，均通过。未受影响的用例复用前次结果。
- 本地未接入真实账户、交易所和服务器。Linux 全量验收由主线 CI 执行，未使用 WSL。

~~~quality
{"reviewed":"8dded3dc4a628da44f20e3312ee648ad825bdab3","findings":[]}
~~~
