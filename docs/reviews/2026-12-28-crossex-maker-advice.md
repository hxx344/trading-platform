# CrossEx 挂单腿建议审查

2026-12-28，R2。发布范围 `d2b2c3c9..985cb0fc`，功能基线 `acd674ab`，修复 `985cb0fc`。回滚目标为已核实带签名附件的正式版 `v0.394.2`，本次没有数据、配置或接口迁移。

## 范围与审查

- 只改 `web/src/crossex/` 下的 `CrossExPage.tsx`、`CrossExMarket.tsx`、`CrossExMakerAdvice.tsx`、`maker-advice.ts` 和 `crossex.css`，以及两份挂单建议测试、[模块说明](../crossex.md#挂单腿建议2026-12-28r2)和[索引](../module-index.md)。未改执行器、交易请求或自动选择。
- 作者自审后，隔离上下文只读首审 `066fcea9..3249510f`，核对两腿开平买卖方向、独立折算首批、滑点范围、盘口撤销和用户选择。主线更新后从 `d2b2c3c9` 单独取发布工作树，保留新的 Quotes 包装。逐行对比确认功能差异仅适配 memo 声明，修复差异只另更新回滚版本。
- 另一位独立审查者按 `acd674ab..985cb0fc` 复核修复，并看迁入主线的 range-diff 和直接调用方。P0、P1 均为零。

## 问题与处理

- P2-1 已修复。同所、同标的且同方向的合约短名称可重名。按钮和建议复用可区分计价币的标签，对冲表和原因共用合约名称。单测反转优势，390 像素浏览器实测 Bybit BTC/USDT 多与 BTC/USDC 多。
- P2-2 登记。父组件更新时重新创建 Ticket，可能使 Quotes 的 memo 浅比较失效，多渲染一次盘口。行情推送仍由 Quotes 内部处理，建议使用同一订阅，首批计算和盘口深度计算各自保留缓存。未量化额外开销。后续按父组件刷新场景测量，有必要时单独隔离盘口视图，不能忽略表单更新。

## 验收

在 `v0.394.2` 上用 Windows 原生环境重跑，全部通过。

- `pnpm check`、`pnpm build:web`、`git diff --check`。
- `node --test web/test/crossex-maker-advice.test.mjs web/test/crossex-form.test.mjs web/test/crossex-entry.test.mjs` 共 65 项。包括两侧深度不足、不同步、滑点边界、KORU 挂单方切换、尾批和名义配比。
- `node --test web/browser/crossex-maker-advice.test.mjs` 两项，`node --test --test-concurrency=2 web/browser/crossex-books.test.mjs web/browser/crossex-venues.test.mjs web/browser/crossex-sizing.test.mjs web/browser/crossex-maker.test.mjs web/browser/crossex-pairs.test.mjs` 二十项。1280 与 390 宽度无页面横向溢出或 CSP 违规，核对 FIGHT 档位切换、撤盘和恢复、RPI 限制、建议翻转、预览保留手选腿。建议未额外订阅、未发交易请求。
- 测试初稿将默认 A 当成显式字段，按原有协议改为断言省略。截图保留光标，避免浏览器截图临时样式影响内联样式检查。

仅用隔离行情和账户替身。未接实盘、未部署服务器。Linux 全量回归和签名由正式发布门禁核实。
