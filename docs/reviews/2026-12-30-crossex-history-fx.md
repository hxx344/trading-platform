# CrossEx 双腿历史图的 USDT 与 USDC 折算

2026-12-30，R2。自审与独立只读审查范围为 `8d4131f7..0a718fa6`。改动限于 `src/crossex/price-{identity,history,history-source,window}.ts`、`web/src/crossex/WorkbenchTrend.tsx`、`trade-trend.ts` 和对应样式、行情单测与浏览器用例、[模块说明](../crossex.md#usdt-与-usdc-双腿历史价差2026-12-30r2)和[索引](../module-index.md)。已核实 [v0.427.0](https://github.com/hxx344/trading-platform/releases/tag/v0.427.0) 正式版与九项锁定附件。回退无需迁移。

## 核对范围

- 用 OKX 多 `AAVE-USDT-SWAP` 和 Binance 空 `AAVEUSDC` 复现。原生合约可识别，原页面在发送请求前因报价单位不同而终止。历史图现在仅对符合条件的组合按需拉取同一时间窗的 Binance USDC/USDT 现货成交，保留原币读数。实时一档、组合列表及开仓成本仍不直接比较不同报价单位。
- 现货目录、缓存键及闭合时间独立核验。交换合约顺序、反转多空、现货断源或错配、零量、单腿缺数与旧接口无汇率均有检查。原币与折算线分开，缺汇率不会借用相邻时点。两边均未确认的同名股票不据此当成同一代币。
- 独立审查按正反向多空复算，并核对收盘右边界、现货独立缓存、零量与错时、断源分图及实时一档、列表调用点。未发现 P0、P1 或 P2。

## 验证

- Windows 原生 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --check` 通过。`pnpm quality:plan` 要求预验。`pnpm quality:test` 所选 16 个文件通过。直接运行历史行情来源、读取与图表三个文件共 27 项通过，包含原价相等但现货偏离平价的双向回归。
- 生产构建配合隔离 HTTP 替身。Playwright 在 Chrome 1280 和 390 宽度通过 `crossex-books.test.mjs` 全部 5 项和 `crossex-portfolio.test.mjs` 工作台图表联动、详细面板切换 2 项。两腿收盘均为 92，现货汇率 1.002，折算空腿 92.184，价差 +20.00 bp。四小时窗口缺一分钟时显示有效 239/240，放大后键盘移至缺口显示缺汇率。现货断源后两腿分图，重试恢复。截图无横向溢出，未捕获 CSP 违规或页面异常，新增场景无委托。
- 未运行真实交易所、实盘、服务器入口及 WSL。Linux 全量检查交给候选与正式发布 CI。

## 候选回归与增量复审

- 另用替身账户从多组合工作台打开 AAVE 双腿。在 1280 和 390 宽度分别核对正向 +20.00 bp、反向 −19.96 bp。实时一档未混入历史值，未发出交易写请求或委托。
- [首个候选](https://github.com/hxx344/trading-platform/actions/runs/52721950303) 两轮分别在暂停任务、残腿核对时等待「切换中」超时。P2 测试时序问题。Windows 复现切换空腿先请求 OKX 的含历史状态，再取消并改读 `history=0`。浏览器只扣留首个请求，第二份响应可在断言前结束切换。
- `a14f0021..f38e7180` 仅改 `web/browser/crossex-orders.test.mjs`。同一用例的账户设置、暂停和残腿三处改在替身服务等待，放行后核查 OKX 报价。保留原保护断言，退出时恢复读取方法并放行在途响应。独立增量复审确认 P2 已闭环，无新增 P0、P1 或 P2。
- `git diff --check`、`pnpm lint:ts` 和 `node --test --test-timeout=90000 web/browser/crossex-orders.test.mjs` 两项通过。超时用例再用两个独立进程并发复跑，两次均通过。生产源码和单测相对 `0a718fa6` 无差异，复用上文构建、类型与单测结果。

~~~quality
{"reviewed":"f38e7180d3176544a5d06e3c3612d8086732d6b5","findings":[]}
~~~
