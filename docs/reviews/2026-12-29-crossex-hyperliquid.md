# CrossEx 通用双腿排除 Hyperliquid

2026-12-29，R2。独立只读首审范围 `5ecd1f3e..bddaf168`，修复增量 `bddaf168..96637f91`。已核对回滚版 [v0.408.0](https://github.com/hxx344/trading-platform/releases/tag/v0.408.0) 为正式版，九个附件齐全。回滚不需要迁移配置或账本。

## 范围与自审

- [通用双腿](../crossex.md#通用双腿可选场所2026-12-29r2)涉及 `src/crossex` 的场所类型、入口身份、目录、HTTP 读取及 `web/src/crossex` 的链接、页面、盘口和自定义选择。页面目录在计数和截断前过滤，缓存回退也生效。保留内部目录供除息策略与存量组合核对。未修改账户绑定、交易权限、执行器、未决恢复或自动调仓。
- [合约价差](../monitor.md#crossex-交易入口)涉及 `web/src/monitor-perpetual` 的导入、工具栏、预设、偏好恢复与导入导出。价格与资金费方向均不提供 Hyperliquid 的 CrossEx 跳转。用 Gate 多、Hyperliquid 空的 PUMP 链接及反向链接验证不请求目录、状态、盘口或委托。原生跨所入口及其他只读场所保留。
- [多腿求解](../funding-arb.md#多腿求解的-crossex-对比范围2026-12-29r2回滚-v04080)只调整 `src/funding-arb/multi-leg-solver.ts` 的 CrossEx 基准场所。实时和静态来源均排除 Hyperliquid。用只有 Binance 与 Hyperliquid 的原生组合验证可求解且无 CrossEx 对比值。

## 独立审查与修复

首审发现一项 P1 和一项 P2。在功能基线上补充浏览器用例，两项均复现。

- P1　原先的链接解析也供存量组合展示开平价差使用。限制入口后，存量 Bybit 与 Hyperliquid 同为 BTC/USDC 的等量组合丢失价差行。分开 `comparableSymbols` 与 `entrySymbols`，[盘口](../../web/src/crossex/CrossExMarket.tsx)继续核对可比性，[入口](../../web/src/crossex/crossex-entry.ts)另验可选场所。[浏览器用例](../../web/browser/crossex-pairs.test.mjs)核实开平价差、重新选腿与旧链接。
- P2　旧开关关闭时手选同样五所和跨币换算，也会被初版迁移覆盖。恢复和导入都检查原偏好中开关明确为真、预设、五所范围与跨币条件。手选保留并撤下失效的预设名。[浏览器用例](../../web/browser/monitor-loading-spread.test.mjs)核对开关两种状态，[备份测试](../../web/test/perpetual/preferences-transfer.test.mjs)覆盖开关缺失和重复导入。

另一名审查者隔离上下文，只读复核 `bddaf168..96637f91` 及直接调用方和对应测试。确认两项均已闭环，无新增问题，无未决 P0、P1 或 P2。

## 验证

Windows 原生环境，使用替身账户、隔离数据和生产前端包。

- `pnpm check`、`pnpm build:web` 和 `git diff --check` 通过。修复后重新运行。
- `node --test --test-concurrency=2 test/crossex-multi-pair.test.ts test/audit-exec-crossex-defects.test.ts test/exdiv-arb-cross.test.ts test/funding-arb-multi-leg-solver.test.ts test/funding-arb-multi-leg-http.test.ts` 通过 88 项。修复未改服务端，复用结果。
- `node --test web/test/crossex-entry.test.mjs web/test/perpetual/truth-filters.test.mjs web/test/perpetual/preferences-transfer.test.mjs` 修复后通过 27 项。复用此前 `web/test/crossex-form.test.mjs` 的 48 项。
- `node --test --test-concurrency=2 web/browser/monitor-loading-spread.test.mjs web/browser/crossex-pairs.test.mjs web/browser/crossex-venues.test.mjs` 通过 19 项，复核 1280 和 390 宽度截图，无页面横向溢出或 CSP 违规。修复后重跑前两个文件通过 14 项，复用最后一份的 5 项。
- 未运行真实交易所、真实账户、实盘操作或服务器部署。全量及 Linux 检查由发布提交的主线 CI 执行。
