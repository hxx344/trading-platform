# CrossEx 慢请求后盘口持续过期

2027-01-02，R2。基线 `dfa16c1a`，首审功能提交 `a3e4188f`。仅修改页面行情读取、时效判断和测试。无接口、配置或数据迁移，可退回已核实的不可变正式版 [v0.439.7](https://github.com/hxx344/trading-platform/releases/tag/v0.439.7)，该版在慢读后可能需重载页面。

## P1 缺陷 CX-BOOK-CLOCK

服务端在状态读取后生成 `state.now`。账户采用请求起点推算剩余时效，盘口把同一估计当成已观测到的服务端时间，并跨请求保留最大偏差。生成快照前等待 6.5 秒可让两腿持续显示「已过期」。切换组合、页内刷新和推送重连均无法消除偏差。

- [状态读取](../../web/src/crossex/use-crossex-read.ts)把成功接收时刻与原始请求起点保存在同一快照里。读取与推送共用 [单调时钟](../../web/src/crossex/crossex-display.ts)。[工作台](../../web/src/crossex/CrossExPage.tsx)经 [会话视图](../../web/src/crossex/use-crossex-session.ts)取值，[双通道对比](../../web/src/arbitrage/Comparison.tsx)的独立订阅采用同一规则。
- [盘口订阅](../../web/src/crossex/use-crossex-books.ts)只用服务端时间与本机接收时刻校时，保留已见的较新时间。[报价组件](../../web/src/crossex/CrossExMarket.tsx)按推送时间判断实时深度。REST 回退、试算、账户和预览仍计入当次请求耗时。撤盘、合约身份和时间回退检查保留。交易执行订阅、写请求和风控均未调整。

## 验收

- 在旧版运行新增的 [MAGMA 浏览器回归](../../web/browser/crossex-books.test.mjs)，下一次状态请求挂起时收不到预期的 Bybit 卖一。修复后推送恢复双腿和价差，账户仍过期。再撤掉推送，慢响应的 REST 不可用，下一轮快速读取成功后恢复。另用 [单测](../../web/test/crossex-spread.test.mjs)核对生成后滞留、缓存重挂载、满 6 秒、超前 1001 毫秒和撤盘。
- Windows 原生 `pnpm check`、`pnpm lint:ts`、`pnpm quality:test`（16 个文件）和 `git diff --check` 通过。执行 `pnpm build:web` 后，最终 `pnpm quality:plan --browser` 重新构建并通过 19 项。补充运行 `arbitrage-desk`、`crossex-pairs`、`crossex-portfolio-confirm` 和 `crossex-portfolio-groups` 的对比、账户时效与组合切换用例，10 项通过。覆盖 1280、390 宽度，检查无横向溢出及 CSP 异常。
- 另在本机隔离浏览器实等 6.5 秒，模拟每 200 毫秒推送。MAGMA 多 Bybit 空 Binance、切到 1000PEPE 多 Binance 空 OKX、页内刷新及断流回退均显示「同步」，未重载页面，交易写请求为零。未接真实账户、交易所、服务器，未用 WSL。候选、主线和签名发布由 GitHub Actions 核验。

## 独立审查

隔离只读审查固定差异 `dfa16c1a..a3e4188f` 及其直接调用方和回归用例。按 D1–D7 复核慢读、缓存重挂、切组、断流、撤盘、时间边界和两个行情入口。原有 P1 已修复，未发现新增 P0、P1 或 P2。审查复用以上测试结果。

~~~quality
{"reviewed":"a3e4188f6560cd02bc0008c4a50f9c907fe948bf","findings":[{"id":"CX-BOOK-CLOCK","severity":"P1","cause":"http-elapsed-retained-as-book-clock-offset","file":"web/browser/crossex-books.test.mjs","title":"CrossEx 慢请求不能永久推快双腿盘口时钟，实时推送与下一轮 REST 独立恢复"}]}
~~~
