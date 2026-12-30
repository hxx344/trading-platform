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

~~~quality
{"reviewed":"0a718fa631067ff51b7cfaa96d834e949894d6ec","findings":[]}
~~~
