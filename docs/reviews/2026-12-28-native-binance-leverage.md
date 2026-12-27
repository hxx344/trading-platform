# 2026-12-28 原生跨所开仓按币安持仓上限自动降杠杆

## 范围与结论

本批为 R3，涉及同账户合约杠杆写入和首腿拒单后的委托恢复。功能首审固定在 `5c3264e1..54297b19`。两路独立只读审查分别追踪执行恢复和权限、资金边界，以本地固定差异和交易所替身核查。修复使用独立提交 `ea8b4332`，换审查者深审增量 `54297b19..ea8b4332` 及其直接调用方。复审通过，首审 2 项 P0、3 项 P1 和 4 项 P2 全部修复，未发现新的阻断或待核项。

- 连接器与执行器涉及 `src/connector.ts`、`src/live/binance.ts`、`src/legs/{executor,binance-capacity}.ts`。
- 规则和确认流程涉及 `src/native-spread/{execution,executor-runtime,records,rules}.ts` 和 `web/src/native-spread/NativeSpreadPage.tsx`。
- 附带 `test/{live-binance.test,live-fake-binance,native-binance-leverage.test,native-execution-fast.test}.ts`、`web/browser/native-spread-timed.test.mjs` 及 `docs/{executor,native-spread,module-index}.md`。

核对首腿开仓前的双向名义额、只降不升、保证金增量、双腿持仓和挂单、同账户锁、启动时确认的身份和原委托证据。调档在任务内记录意图后写入，丢回执仅回读，待核委托不换号重发。平仓、手工释放和终态任务沿用原流程。

## 首审问题及处理

|等级|触发条件|修复及证据|
|---|---|---|
|P0|校时期间交易所杠杆被改到更低倍数，旧目标可能升杠杆|首次写入、校时重发均重查账户和原档位。校时期间 50 倍改为 10 倍后，目标 20 倍的请求不会重发。未变化才重试。|
|P0|升级前的规则重新预览后取得调档权限|授权跟随确认时的规则保存。旧规则重启额度足够照常执行，额度不足时未发首腿、未写杠杆。|
|P1|反向持仓在规则确认后变化|保存首次确认的反向仓量和持仓模式，后续开仓比较原值。外部增仓时阻断，平仓不受新增条件影响。|
|P1|补单使用旧卖一，首腿签名时未随更新的盘口复核容量|对冲拒单后重取盘口，发首腿前重算更新的额度和调档后保证金。覆盖卖一上升、保证金 105 与 104.99 以及签名期间仅卖一越界。|
|P1|调档已确认且首腿零成交，价格越界仍将规则转为待核|仅当首腿全为明确零成交的限额拒单、无对冲且对应调档已验证，行情或预算不再达标才按空批次处理。分时规则保持等待，已开数量不变。|
|P2|保证金精度、撤单时新成交的测试不足|覆盖双向持仓增量、精度相差 10⁻¹⁸ 和向上取整。Maker 首腿已成 0.005，撤单间再成 0.002，核清后按 0.007 补齐。|
|P2|模拟账户提示和普通拒单说明易误读|开仓提示限定实盘，平仓不展示。执行器文档注明 -2027 例外。|

## 验证

- Windows 原生 `pnpm check`、`pnpm build:web`、`git diff --check` 通过。
- `node --test --test-concurrency=2 test/live-binance.test.ts test/native-binance-leverage.test.ts test/native-execution-fast.test.ts test/native-spread.test.ts test/native-spread-timed.test.ts test/native-spread-ladder.test.ts test/native-spread-venues.test.ts test/native-spread-hyperliquid.test.ts test/executor.test.ts test/native-spread-funding.test.ts test/native-spread-strategy.test.ts test/native-spread-dex-funding-alo.test.ts` 通过 383 项。另 3 组需要历史源码的用例用 `v0.165.0`、`v0.166.0`、`v0.269.2` 的本地归档补跑，含子用例 16 项通过。
- `test/live-wiring.test.ts` 在 Windows 通过 7 项，Linux 属主与目录同步、账户进程锁 3 项在 Windows 运行失败，交正式 CI。未改平台适配和安装流程。
- `node --test --test-name-pattern "原生分时开仓应答丢失" web/browser/native-spread-timed.test.mjs` 通过，检查 1280 和 390 像素预览、确认、平仓提示。
- 本地隔离 SQLite 和两个实际连接器接入替身，重放 Bybit FOK 已开多 10 PIEVERSE、Binance 开空拒绝 -2027，50 倍降至 20 倍并确认后完成，最终两腿为 +10 和 −10，首腿仅发一次。
- 未使用 WSL，未接真实账户、运行真实服务或部署。全量测试及 Linux 行为由发布提交的主线 CI 把关。

## 回滚

上一个已签名正式版为 [v0.398.2](https://github.com/hxx344/trading-platform/releases/tag/v0.398.2)。停止新开仓，核清原委托、在途调档、持仓和挂单后保留原库回退。回滚代码不会改回交易所的杠杆。旧版不会自动处理该限额拒单。
