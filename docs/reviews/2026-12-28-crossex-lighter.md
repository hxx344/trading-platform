# 2026-12-28 CrossEx 接入 Lighter USDC 永续交易

## 范围与现场

R3。目标为 CrossEx 现有专户内的永续双腿开平、调仓与恢复。按 Gate 与原生市场规格分别核对合约、风控、深度、上限和时效。Lighter 支持限价 POC 或 IOC。只有明确支持 RPI 的对侧合约可作为 RPI 挂单腿。Deribit、Aster、Kraken 仍只读。功能与回退边界见 [CrossEx 模块文档](../crossex.md)。

| 独立审查 | 固定区间 | 二进制完整索引差异 SHA-256 |
| --- | --- | --- |
| 交易执行与账户、行情与交易准入两路首审 | `a12624ee..5139636b` | `29c81c4867a66345dcfb8dd9107fa782d3108cb1339ff01d68a47ddf73b36b28` |
| 新审查人对修复和新增分支做 R3 增量复审 | `5139636b..a5de92c7` | `a2f8469d53c348200000b25e4885d798d156489c207e8e52904e5dbf313ff82c` |
| 独立复核拒单重启测试 | `a5de92c7..c2367efd` | `61230907201559f248f32c240e7bf7f166e5904e9b93c641957f18a10e79f069` |

使用 Windows 原生 Git，按 `git diff --binary --full-index --no-ext-diff --no-textconv` 生成差异。交易边界通过本地 Codex Security 补丁风险审查。首审与复审隔离作者上下文，复审限增量、直接调用方和对应测试。

- 后端涉及 `src/crossex/` 的 types、pair、catalog、market、book-spec、lighter、lighter-rules、guards、pair-pricing、client、generic-exec、service、rebalance、adl，另有 `src/service/rollback-rules.ts`。
- 前端涉及 `web/src/crossex/` 的 CrossExPage、CrossExMarket、CrossExCustomPairPanel、crossex-form、use-crossex、use-crossex-books。
- 测试涉及 `test/` 下的 audit-exec-crossex-defects、crossex-client、crossex-lighter、crossex-portfolio-adl、crossex-r3-hardening、rollback-preview，另含 `web/test/crossex-form.test.mjs` 及 `web/browser/` 的 crossex-fixture 与 crossex-venues。文档更新 `docs/crossex.md`、`docs/module-index.md`。

## 审查结果

首轮阻止合入。两路重复的账户与容量问题已按根因合并。以下修复集中于 `a5de92c7`。

| 等级 | 触发与处理 | 验证 |
| --- | --- | --- |
| P0 | 非共享组合按标记价算补仓量会超额。含 Lighter 的组合按标记价、保护限价、买一三者最高值封顶，核对杠杆档位、保证金、实际限价及全户预留 | `crossex-r3-hardening` 互换两腿，容量 1000、限价 101.10 时下 9.8，预留 990.78。手动收紧至 101.05 时预留 990.29。档位缩量、无保证金、零容量、缺逐仓币种及名义超限均有断言 |
| P0 | 多条 USDC 行取最后一价可能混入其他 UID。核验 UID、场所、唯一性和不同场所价格一致性，异常时不给 USDC 折算价 | `crossex-client` 通过账户接口替身交换行序，包含异 UID、未知场所、重复、缺失、不同价及一致正价。缺估值的开仓在试算和执行中拦截 |
| P1 | 对侧 ADL 全额触发时，首批估算可能超过原生上限。将缩批和实际限价校验下沉到估算与执行共用的函数 | `crossex-portfolio-adl` 持有 30、上限 2000 USDC，首批 20、剩余 10。缺规格或不足最小量时取消估算并拒发 |
| P1 | 另一腿是 Hyperliquid 且具备有效规则时，补差或只减回退可能发送 FOK。该组合两腿均按保护价 IOC 修复 | `crossex-portfolio-adl` 部成 3 后重启，仅补或退 7。客户端拒绝非只减回退和非法编号 |
| P2 | 明确的请求额度拒绝仍可能重挂。同步或原号终态确认拒绝时清除自动续跑授权 | `crossex-portfolio-adl` 回放开平仓、单批与分批、同步拒绝和零成 REJECT / FAIL，重启无续跑时间 |

补充旧版无法载入含 Lighter 附加组合的回退预览提示。只根据本地账本文件存在性提示人工核实，未增加账户访问、数据库迁移或自动清仓。

复审确认所有原问题已关闭，提出一项 P2 测试缺口。`c2367efd` 补充对冲额度拒绝及重启回放。重开账本后调用 `markRestart`，核验第二腿同步拒单及 REJECT、FAIL 终态均保留 Bybit 的 10 枚首腿成交与未对冲差额，另一组份额不变，任务进入人工复核且无自动授权。独立测试复审通过。无剩余 P0、P1、P2。

## 验证与限制

- Windows 原生 `pnpm check` 和 `pnpm build:web` 通过。前端构建后无页面源码变更，沿用该产物验收。统一逐仓提示后重跑 `pnpm check` 与 `crossex-r3-hardening` 24 项通过。
- `node --test` 定向运行 Lighter、账户客户端、组合 ADL、R3 加固、多组合、盘口、定价、执行审计、表单及组合账户共 294 项，WS、组合、账本、移交、成本和自动恢复 76 项，回退预览 31 项，执行器 ADL 等 33 项通过。追加重启用例后重跑 `pnpm check` 和 `crossex-portfolio-adl` 18 项通过，净增 1 项。
- Playwright 隔离环境下 `web/browser/crossex-venues.test.mjs` 与 `web/browser/crossex-maker.test.mjs` 共 9 项通过。1280 和 390 宽度下，TRUMP/USDC Lighter 多与 Bybit 空可切换挂单方、预览和二次确认。确认前无发单，确认后替身收到 100 TRUMP 挂单和 100 TRUMP 限价对冲。
- 使用公开合约信息核对字段，账户、签名请求、成交、重启及浏览器验证均为隔离替身。未使用实盘专户、探针或 WSL，未部署。真实交易权限、账户估值和方向额度以实时返回为准。Linux 全量与签名由正式发布工作流核验。

## 回退

回退目标为已核实正式附件的 `v0.393.1`。停止新任务及自动操作，按原号核清未决委托、残腿和持仓。确认含 Lighter 的组合已空仓，再移除相关空闲组合和收藏，保留账本后回退。无法核清时保留当前版本。旧版仅可查看 Lighter 行情。

## 主线门禁后的修正（2026-12-28，R2）

[首次主线 CI](https://github.com/hxx344/trading-platform/actions/runs/52153811269) 两次在 `web/test/crossex-entry.test.mjs` 原第 183 行失败。原有断言将 Lighter 列入只读入口，与本次支持范围冲突。本地首轮只运行了表单与浏览器用例，遗漏了价差导入单测。首轮另有资金费多腿求解性能用例超时，自动重跑通过，未改求解代码和阈值。[原发布门禁](https://github.com/hxx344/trading-platform/actions/runs/52153811357) 阻止签名发布。保留 v0.394.0 标签，已核对该版本无正式附件。

修正范围 `0bc694b5..51fcc5cb`。原测试继续覆盖 Deribit、Aster 和 Kraken 只读以及 Hyperliquid 主盘入口。为 Lighter 与 Bybit 的 TRUMP/USDC 增加双向合约映射、仅导入合约、默认 Maker、目录缺失与结算币不匹配断言。`src/service/rollback-rules.ts` 及 `test/rollback-preview.test.ts` 将首个有效边界改为 v0.394.1，排除 v0.394.0，回滚目标仍为 v0.393.1。同步 `docs/crossex.md`。无交易逻辑、界面源码和升级执行变动。

本地 `pnpm check`、`git diff --check` 与 CrossEx 的 entry、form、portfolio、spread、write 五组前端单测及 rollback-preview 共 113 项通过。复用前文的构建、执行器和浏览器验收。未接实盘，Linux 全量重跑由新版本主线 CI 把关。独立增量只读复审通过，P0、P1、P2 均为 0。
