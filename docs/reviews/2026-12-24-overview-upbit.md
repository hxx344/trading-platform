# 总览 CrossEx 参考价与 Cap YT 盘口审查（2026-12-24）

## 范围与回滚

R2，Windows 原生。独立只读首审 `402819d9..bcda97e9`，修复差异 `bcda97e9..a6bc7f99`。可回滚到正式版 v0.370.0，已核实八项附件。无数据库、运行配置、权限及交易执行变更。

- [总览](../global-risk.md)涉及 `src/service/{domain-assembly,cockpit-wiring,global-risk}.ts`、共用的 `src/crossex/entry-identity.ts`、合约价差与 CrossEx 页面导入路径和 `OverviewPage.tsx`。行情与账户读取限于本地快照，账户只提供价格，归属以账本为准。公共监控停用、无匹配合约或缺少新鲜换算时仍给出缺价提示。
- [Cap YT](../cap-yt.md)涉及 `src/cap-yt/{clients,feed,model,dump-model}.ts`、`cap-yt-form.ts`、`CapYtDumpPanel.tsx`。核对盘口、成交、汇率、全球参考价和告警依赖。接口拒绝、格式异常等整体读取失败沿用原有冷却，未以请求完成时间延长有效期。

## 主线同步

同步 Cap YT 退出评估至 `ec13e59c` 后，交付代码区间为 `ec13e59c..07f90b3f`。原首审、修复、测试提交依次对应 `e8bbc056`、`2ceba233` 和 `07f90b3f`。`git range-diff` 确认补丁一致。共用文件仅有不重叠的改动，重跑 `pnpm check`、`pnpm build:web`、Cap YT 相关测试 77 项和 Playwright 主页面及退出评估两项，全部通过。总览与报价匹配复用原检查，保留已核实的回滚版本。

## 独立审查与处理

| 等级 | 复现与处理 | 回归 |
| --- | --- | --- |
| P1-1 | Upbit 成交或汇率过期时全球参考价仍显示已过期的 Bybit 0.04。切换到 Gate 0.035，同时保留空溢价 | `web/test/cap-yt-form.test.mjs` |
| P1-2 | 同毫秒 Gate KORU 标记价冲突导致虚增 125,000 美元净额。拒用冲突字段，改用可信双边中间价或提示缺价 | `test/global-risk.test.ts` 股票标记价冲突 |
| P1-3 | OKX USDC 永续价覆盖 X-Perps 价格，将 103,000 净额错算成 95,000。改用原生合约匹配，独立持仓保留 | `test/global-risk.test.ts` OKX USDC 永续 |
| P2-1 | 行情更新但最近交易超过 180 秒时仍计算溢价与美元深度。分别核对 CAP、USDT 的成交时间 | `test/cap-yt-dump.test.ts` 盘口、成交与换汇时钟 |

独立增量复核确认上述四项闭环。复核另发现 P2，买一和卖一冲突测试共用了上一轮状态。`a6bc7f99..b5bcd933` 仅改测试，每轮恢复初始报价并断言对侧无冲突，重跑 `node --test test/global-risk.test.ts` 44 项及 `pnpm check` 通过。独立复审确认该项已闭环，无未决 P0、P1、P2。

## 验证

- 四个问题均在修复前以离线数据重现，修复后定向用例全部通过。等量持仓一侧缺价只预警，相反方向的独立大额仓和真实残腿仍高危。所有单价都失效时显示待估价。
- `pnpm check`、`pnpm build:web`、`git diff --check` 通过。`node --test --test-concurrency=2 test/global-risk.test.ts test/gate-margin-cache.test.ts test/cap-yt.test.ts test/cap-yt-dump.test.ts test/cap-yt-alerts.test.ts web/test/cap-yt-form.test.mjs web/test/crossex-entry.test.mjs web/test/crossex-spread.test.mjs` 通过 147 项。
- 采用 Playwright 替身后端。`node --test --test-concurrency=2 --test-timeout=100000 --test-name-pattern="默认首页总览驾驶舱|桌面 1280×800" web/browser/overview.test.mjs web/browser/cap-yt.test.mjs` 通过 3 项。核对 1280 和 390 像素宽度的截图、缺价提示、盘口深度与陈旧成交、页面溢出及 CSP。开启截图时 Playwright 默认隐藏光标留下内联样式，改为保留光标后连同原有样式断言通过。复用相同前端输入下的浏览器结果。
- 未用 WSL、未连接真实交易所、未发通知，未部署服务器。全量测试与 Linux 验收由正式发布 CI 执行。
