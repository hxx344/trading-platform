# Cap YT 逐日卖出净收益与情景最高点

2026-12-24 · R2 · 回滚 v0.372.0。核对过该正式版的锁定附件，无结构变更或数据迁移。

## 范围

首审固定 `f586070d..7b186a0d`。覆盖 `src/cap-yt/{store,model,feed,exit}.ts`、`web/src/cap-yt/{CapYtPage.tsx,CapYtExitPanel.tsx,CapYtSalePanel.tsx,cap-yt-sale.ts,cap-yt.css}`、`test/cap-yt.test.ts`、`web/test/cap-yt-exit.test.mjs`、`web/browser/cap-yt.test.mjs`、模块文档及索引。复用原始行情、资格、底息和空单，从已核实的退出采样读取公开价量。无新轮询、权限、下单、告警、存储结构或依赖变更。

首审后同步主线。除息测试更新后映射为 `3e22ae22..f59a25ac`，补丁不变。随后 `v0.372.0` 新增 Binance 已结算空单流水，在独立交付分支以该版本为底重放原功能，`git range-diff` 仅索引和浏览器断言上下文变化，不覆盖主线新增的验证。发布范围 `c2c71bec..f8405852`（功能）与 `f8405852..f1ccb201`（修复、已结算收支与过期适配）。

## 自审与独立只读审查

- 首审 P0 为 0、P1 两项、P2 为 0。逐项验证见下表。
- 净收益计入持仓市值、底息、奖励、旧空与模拟补空估值，已结算收支只由上游调整净成本一次。复用页面的到期与失效判断，流水待核时只展示差额。未计入其他平台历史收支及退出后至实际领取的价格风险。

| 编号 | 触发与影响 | 修复及验证 |
| --- | --- | --- |
| P1-1 | 百万数量乘展示价会放大舍入误差，临近到期可改变最高日，两笔不同入场价的空单可能误差一美元 | 退出计算使用未舍入的 APY 和价格，旧空逐笔验证开仓价后取总名义金额。`web/test/cap-yt-exit.test.mjs` 从真实快照核验临期舍零、今天更优及旧空 29061 美元 |
| P1-2 | 普通五分钟行情桶混合不同轮次的值，错期规模会夸大稀释 | `store.saleReference` 仅取退出同轮有效表的公开字段。`test/cap-yt.test.ts` 验证普通桶不得用、一至七天边界及过旧撤下。无历史按现值平推并提示 |

隔离上下文对 `f8405852..f1ccb201` 独立增量复审通过。两项 P1 均闭环，P0、P1、P2 新增及遗留均为 0。

## 检查

- Windows 原生 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 通过。核对暂存差异、署名和 `git diff --check`。
- `node --test test/cap-yt.test.ts test/cap-yt-cash.test.ts test/cap-yt-interest.test.ts web/test/cap-yt-exit.test.mjs web/test/cap-yt-form.test.mjs web/test/cap-yt-hedge-plan.test.mjs test/cap-yt-dump.test.ts` 在最新主线整合后通过 114 项。覆盖持仓与成本缺失、过期、池耗尽与扩容、末段、并列、全负、对冲归属、费用及参考窗口。
- `node --test web/browser/cap-yt.test.mjs` 通过 7 项。生产构建和替身 Chrome，1280 及 390 宽截图检查日期、峰值、键盘、点选、补录后切回净收益、清除陈旧判断、参数切换、CSP 和横向溢出。严格定位提示文字并同步变幅文案后重跑。
- 自审另用固定种子 1618 生成 1,000 组情景，逐点对照卖出净额、底息、累计奖励市值、原空与补空损益减成本、净投入。51,577 个点与增量公式差值均小于 0.0000001 美元，确认最高点为最大分值首次出现的位置。覆盖现在 420 组、中途 375 组、到期 205 组。
- 未连接真实账户，未使用 WSL、实盘或部署。Linux 与全量测试由正式提交 CI 核实。
