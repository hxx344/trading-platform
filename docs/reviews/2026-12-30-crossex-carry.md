# 2026-12-30 CrossEx 历史净资金费差与回本试算审查

## 范围

- R2，功能差异 `0667deaa..3abdc771`。涉及 [模块说明](../crossex-carry.md)、`web/src/crossex/` 下的 `CrossExPage.tsx`、`CrossExPortfolio.tsx`、`CrossExCarry.tsx`、`carry-history.ts`、`carry-costs.ts`、`crossex-carry.css`，以及 `web/test/` 和 `web/browser/` 中的 `crossex-carry.test.mjs`。
- 由隔离作者上下文的独立审查者只读检查固定功能差异，并按 codex-security 本地核对直接相关的安全边界。修复区间 `3abdc771..c0764c0f` 限于历史计算、组件、对应两项测试文件与模块文档。
- 本地核对 `v0.422.0` 指向基线 `0667deaa`。回滚至该版无需修改配置、数据库或交易账本。统一集成与发布由主指挥负责。

## 审查结论

- 首审无 P0，发现 P1、P2 各一项。另一名独立只读审查者仅复核 `3abdc771..c0764c0f` 修改函数、直接调用者与对应测试，确认两项均闭环，未发现新增 P0、P1、P2，未扩大交易或权限边界。
- 自审按 D1–D7 核对有向原生键、结算截止、前置锚点、时效、频次、费用与深度。历史和账单分区，数量只在展开的当前组合内使用。短期汇总不依赖窗口之外的缺口，30 天不完整时撤下整窗统计和回本天数。
- 只读边界沿 `api.ts`、`src/read-view.ts`、`src/security/write-route-policy.ts` 和 `src/monitor/http.ts` 核对。新请求只向同源监控发送组合键，12 秒超时，沿用登录失效处理。复用 `MakerBookContext`、`feeRates` 和账户快照，不增加私有请求，不修改账单、授权、条件退出或执行。测试凭据只在替身中使用。

| 首审 | 触发与影响 | 修复和证据 |
| --- | --- | --- |
| P1-1 | Hyperliquid 主盘或 Lighter 连续漏掉第 1、3、5 小时，通用变频推断可能当成每两小时结算，令缺失窗口仍显示净收益和回本天数 | `carry-history.ts:71–85,129–148` 在公共分析后按两所固定 UTC 小时检查每个完整日，缺笔或重复影响对应窗口，不改公共采集。单测分别删除两腿的交错三笔，另以等笔错槽验证缺日断线、停用 30 天试算和保留完整短窗 |
| P2-1 | 超时后界面显示自动重试，但错误分支关闭了定时读取 | `CrossExCarry.tsx:18–19,82–119` 按权限、身份与瞬时错误分流。503 标记历史过期并停止回本，保留手动刷新和每分钟复核。浏览器回归验证恢复后显示 2.00 天及 409 清空旧图，临时替身快进 61 秒核对自动重读一次 |

## Windows 原生验收

### 功能基线

- `pnpm install --frozen-lockfile`、`pnpm check`、`pnpm build:web`、`git diff --check 0667deaa..3abdc771` 通过。
- `node --test web/test/crossex-carry.test.mjs web/test/crossex-spread.test.mjs web/test/crossex-portfolio.test.mjs web/test/crossex-insights.test.mjs web/test/perpetual/funding-history-feed.test.mjs web/test/perpetual/funding-stability.test.mjs web/test/svg-plot-geometry.test.mjs` 95 项通过，包含本次新增的 11 项。初次试跑修正了测试数据，较早截止腿的记录需同步截断，多档损耗按实际档量相加为 1.20 USD。
- `node --test --test-concurrency=1 web/browser/crossex-carry.test.mjs web/browser/crossex-insights.test.mjs` 3 项通过。另跑 `node --test --test-concurrency=1 --test-name-pattern="双腿价差走势|规格切换后|当前组合只显示|三栏工作台双腿价格联动" web/browser/crossex-books.test.mjs web/browser/crossex-portfolio.test.mjs` 4 项通过。
- 独立临时目录和随机回环端口下，用 Playwright 载入生产构建与站点 CSP。1280×800 和 390×844 检查空仓、展开才发请求、键盘选点、深度不足撤下结果、恢复数量后回本 2.00 天。页面与组件均无横向溢出，无 CSP 报错。延迟 Binance 响应，切到 OKX 后只显示 4.00 天。390 另验列表为空、触摸查点、监控 503 撤下旧值、重试恢复和切区卸载。初次替身缺少更新检查响应，已补齐，截图保留默认光标以免工具在输入框留下空样式属性。

### 修复后

- `pnpm check`、`pnpm build:web`、`git diff --check 0667deaa..c0764c0f` 通过。`node --test web/test/crossex-carry.test.mjs web/test/perpetual/funding-stability.test.mjs web/test/perpetual/funding-history-feed.test.mjs web/test/svg-plot-geometry.test.mjs` 57 项通过，含 12 项本批测试。`node --test web/browser/crossex-carry.test.mjs` 1 项通过。
- 同一替身重新验收 1280 / 390、键盘、触摸、空列表、双向深度不足、迟到切换、临时失败保留过期图并撤下天数、手动及定时复核。2.00 / 4.00 天断言通过，无 CSP 报错、页面错误和横向溢出。未改动盘口、工作台、账户收益和交易路径，复用基线相关回归结果。
- 未使用 WSL、真实账户、交易所、真实服务入口或部署。未运行 Linux 全量测试、签名发布和其他批次的账户费率接入，交由集成会话核实。
