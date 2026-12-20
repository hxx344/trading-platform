# CrossEx Gate 与 Bybit 行情修复审查

2026-12-20，R3。基线及回滚版本 [v0.334.0](https://github.com/hxx344/trading-platform/releases/tag/v0.334.0)（`bc569b13`）。范围为 `src/crossex/{market,books,bybit-book,pair-pricing,generic-exec}.ts`、`test/crossex-{books,pricing,multi-pair}.test.ts`、`docs/crossex.md`、模块索引与 L208。没有新增依赖、外部接口、配置、账本迁移或交易写入入口。

## 复现与修复

- Gate 原生 `BTW_USDT` 的 `enable_decimal=true`，每张对应 100 BTW。2026-12-20 17:37（UTC+8）的公开 100 档样本中，旧 REST 买卖两侧各有 66、56 个零档，最优买档 0.2 张被截成 0。使用 `X-Gate-Size-Decimal: 1` 的对照样本两侧均无零档。旧 WS 在规格读取时直接拒绝小数张。现对原生合约、深度、普通与 RPI 推送协商相同协议，严格验价量和乘数，不过滤无效档以凑深度。
- Bybit 正常的数字成功码经过无损 JSON 解析变成文本，原比较同时拒绝订单簿和 ticker。旧 50 档订阅只保留初次全量，忽略后续增量。公开流 20 秒观察共 984 帧，最多单侧 73 个变更。修复后严格校验成功码、来源时间与合约，按连接重建深度，断档重新同步。SSE 不用于执行。
- 通用双腿试算补齐盘口时差校验，覆盖 2000/2001 ms 边界。只在价差单独不达标时允许等待。实盘写入仍由现有客户端和账本处理，独立执行 WS 不变。

## 隔离只读审查

首审 `bc569b13..c8e7bbc7` 分为页面行情和交易边界两路，按 D1–D7 和 Codex Security 固定差异风险检查执行。第一轮修复范围为 `c8e7bbc7..fda98d60`。

| 等级 | 触发与后果 | 修复与证据 |
| --- | --- | --- |
| P0 | 定价通过后，落盘时刚好跨过报价有效期，仍可能发送 | `generic-exec.ts` 在首腿发送前复核试算期限，对冲腿单独用重读的标记价、盘口、规则、账户及开仓容量期限。组合测试模拟落盘后过期，验证零发单、残腿待核与新行情可对冲 |
| P1 | 规格变化或失效后，较早的 REST 及迟到的 WS 可能回填 | `books.ts` 共享规格失效时间，按先前源时间与本地时刻取上界。盘口测试覆盖双路撤销、迟到及恢复 |
| P1 | Bybit 撤销末档时交易所时间领先，较早的 REST 可能重现 | `bybit-book.ts`、`books.ts` 引入已验证的源时刻。盘口测试覆盖领先 100 ms 及超过 1000 ms 容差 |
| P2 | 重连同序快照被误丢，后续增量无基线 | `books.ts` 仅用同序全量重建本连接基线。盘口测试验证不会续期，下一笔增量可用 |
| P2 | 价差与保证金同时不满足，首条只显示价差 | `pair-pricing.ts` 最后追加价差提示。定价测试断言保证金原因排在首位 |

首次增量复审确认 P0、Bybit 撤销、重连与提示优先级闭环。Gate 失效期间发生的迟到帧仍可在规格恢复后回填。第二轮仅复审 `fda98d60..fb7abd04`，`updateSpec` 在首次失败和后续恢复都推进撤销界限，涵盖首次失败、已连接后中断和过期元数据。复审通过，P0、P1、P2 均已清零。

## 验证

- Windows 原生 Node 24.22.1。首轮 `node --test --test-reporter=dot test/crossex*.test.ts` 全部 11 个文件通过。随后收紧 Bybit 撤销与过期基线，复跑盘口和定价 52 项。增量修复后 `node --test test/crossex-books.test.ts test/crossex-pricing.test.ts test/crossex-multi-pair.test.ts test/crossex-r3-hardening.test.ts test/crossex-refusal-contract.test.ts` 通过 83 项，补全测试替身的 `cancelMaker` 后再验组合 13 项。其余未受影响结果沿用首轮。
- `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 与 `git diff --check` 通过。生产页面包配合隔离后端执行 `node --test --test-name-pattern='双盘口独立推送|通用双腿预设栏|按金额分批折算' web/browser/crossex.test.mjs`，3/3 通过，覆盖 1280/390、断源回退与过期保护。
- 另用原生 Node 的环境代理访问不带凭据的交易所公开数据，`createMarket().readPair` 连读 6 轮，Gate 100 档、Bybit 50 档双侧完整且有标记价、资金费。用 `createBookStream` 在 `fb7abd04` 观察 207 个 SSE 帧，Gate 普通盘、RPI、Bybit 的不同源时刻各 196、192、200 个，均跨越 40 秒和两轮规格刷新，未见过期或撤盘。该短时样本只验证本机网络。
- 额外用浏览器替身账户、真实公开源和隔离的本地 HTTP 路由选择 Gate BTW 多与 Bybit BTW 空，主腿参考金额 500000、每批 5000 USD。在 1280 和 390 宽度间隔 8 秒读到三路档数 100/100/50、两腿标记价与资金费，在 `fda98d60` 上试算从 2070 更新为 2080 BTW，无 CSP 异常、无横向溢出、无下单。真实行情下仍可能因滑点或风险档位不能预览。
- 未运行真实账户、真实交易、服务入口、服务器部署或 WSL。Linux 全量和签名由发布提交的 CI 与 release 工作流把关。回滚前先停止派发、核清在途订单与持仓，保留账户和账本，旧版会恢复上述行情限制。
- 最终增量 `fb7abd04` 再次执行 `pnpm check`、`pnpm lint:ts`、`node --test test/crossex-books.test.ts test/crossex-multi-pair.test.ts`（27/27）通过。上述隔离浏览器再次验证相同 BTW 组合，两种宽度均显示 2070 BTW 和三路更新，标记价与资金费均正常。该增量只更改页面行情后端与对应测试，沿用先前页面构建及未改动路径的检查结果。
