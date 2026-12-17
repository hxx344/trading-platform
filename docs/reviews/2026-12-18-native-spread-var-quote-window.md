# 原生配对 Var 询价复用与同窗拒绝

2026-12-18，R3。回滚 v0.306.0，无配置或数据迁移。

## 范围与方法

- 用户在原生跨所双腿委托（Variational 多 / Binance 空 ADAUSDT 手动平仓）预览时反复收到“两腿盘口时间相差超过 1500 毫秒，请重新预览”。
- 首轮 `origin/main..caa3c613` 由独立只读审查者按 D1–D7 审查；修补 `caa3c613..07f4cca9` 由新的轻量审查者增量复核。
- 范围为 `src/legs/executor.ts`（`readVariationalQuote`、`readPairQuotes`、`checkPairBooks`、`planPair` 与 `guardLead` 的同窗拒绝信息）、`test/native-spread.test.ts`、`docs/native-spread.md`。

## 根因

含 Variational 的配对先并发读账户、合约规则与 Var 询价，再读 CEX 盘口。旧逻辑在“询价返回到前置读取结束”的等待不超过整个同窗（1500 毫秒）时沿用首份询价，随后的 CEX 读取耗时再叠加上去，等待 0.75–1.5 秒时必然跨窗。现改为按首份询价来源时间与接收时间中较早者计龄，超过半个同窗即补询。沿用决定只影响是否补询，最终 `checkBook`、`sameQuoteWindow` 与连接代次校验不变。

## 发现与处置

| 等级 | 触发与影响 | 处理与验证 |
| --- | --- | --- |
| P3 | 用例未覆盖来源时间滞后、750 毫秒边界与拒绝文本 | 07f4cca9 补用例：滞后 751 毫秒补询、750 毫秒沿用、跨窗拒绝带时间差 |
| P3 | `checkPairBooks` 的跨窗拒绝缺时间差 | 07f4cca9 统一附带接收与来源时间差 |
| P3 | 模块文档新旧口径并存、缺本次回滚版本 | 07f4cca9 改写为新口径并注明 v0.306.0 |
| P3·待核实 | 若 Var 询价来源时间本身常年滞后 750 毫秒以上，补询不能消除跨窗 | 非回归；以新拒绝信息中的“来源相差”在实盘核实 |

`guardLead` 首腿发送路径与 `planPair` 共用 `readPairQuotes`，未单独加用例。复核后未遗留 P0、P1 或 P2。

## 验证

- Windows 原生 `pnpm check` 通过；`node --test test/native-spread.test.ts test/native-spread-clock.test.ts test/native-spread-strategy.test.ts test/phase2.test.ts test/chase.test.ts` 全部通过。新用例在旧执行器上复现 `quote_window` 拒绝。
- 未使用真实 Variational、Binance 行情或委托，未部署服务器。
