# CrossEx 历史成本与实仓残腿

2026-12-21，R2，回滚到已核对正式版和附件的 `v0.346.1`。只改页面、测试和文档，无配置或账本迁移。

## 范围

功能区间 `524e5225..ff6ffd89`，涉及 `web/src/crossex/` 的 `CrossExHistoryPanel.tsx`、`CrossExHistorySummary.tsx`、`CrossExAllTrades.tsx`、`crossex-form.ts`，对应 `web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs` 和 [模块说明](../crossex.md)。历史费用与覆盖范围独立展示，实际残腿沿用持仓区的实仓与归属核对。没有变更历史配对、费用计算、下单、权限、持仓或恢复逻辑。

## 自审与独立只读审查

各轮独立审查分别使用隔离上下文。首审固定 `09747452..898717e0`，复审仅看 `898717e0..3cd10b31`。主线前进后在独立树同步，`git range-diff 09747452..3cd10b31 1081663f..2a2b1d17` 确认两笔补丁分别与 `eead8a00`、`2a2b1d17` 一致。复审无新增 P0 至 P2。

同步 `v0.346.1` 时遇到成交页和测试冲突，经用户确认保留新主线多合约配对表 `CrossExHistoryPairs`、按标的显示数量的 `pairedVolume`、动态场所及计价币提示。合并后的功能与修复提交为 `7e4839a0`、`ff6ffd89`。独立审查者针对 `524e5225..ff6ffd89` 复核合并适配与测试，无新增 P0 至 P3 问题。

| 等级 | 发现与处理 | 验证 |
| --- | --- | --- |
| P0、P1 | 无 | 已核对计数、截断子集、费用、账户隔离与按需加载 |
| P2 | 多计价币时加权价差为空会误报无完整批次。摘要区分原因，双页差价明细使用批次计价币 | 混合 USDT / USDC 两个完整批次，保留两批与各自金额 |
| P2 | 切换明细失败会用新筛选展示旧响应。请求期间隔离不符的表格，失败恢复上次成功的控件和数据 | 503 后保留配对表格和选择，再试成功。鉴权失败清空快照 |
| P3 | 一张委托可有多笔成交，且费用可能全部缺失。改为组数并说明缺费 | 三笔拆分成交合为一组，未返回手续费时提示 |

## 验证

Windows 原生通过 `pnpm check`、`pnpm build:web`、`node --test --test-reporter=spec web/test/crossex-form.test.mjs test/crossex-history.test.ts`（合并后重跑，63 项通过）。

同步主线后用替身服务和生产页面包重跑以下六个 Playwright 场景，全部通过。检查了 1280 和 390 宽度截图、页面溢出和 CSP。1000 股对 1000 股时，近期成本按 880 股汇总，另有 12 组未计入，尾部 2 组在其中。保持历史不变，空头改为 980 股时，仅持仓区提示残腿 20 股。还覆盖了非截断、仅委托、空页、活动单、混合费用、归属不符、Bybit / OKX 的 BTC 数量与 USDC 计价、动态场所筛选和 10 条历史流的跨页加载。

```powershell
node --test --test-reporter=spec --test-name-pattern="CrossEx (近期成交截断|成交历史展示|全部成交按需|历史失败与在途态|常驻持仓情况|普通 Maker 无 RPI)" web/browser/crossex.test.mjs
```

迟到响应的请求序号和取消保护已静态复核。没有连接真实账户、交易所或服务器。全量 Linux 测试、签名和发布由对应版本的主线 CI 与发布工作流执行。
