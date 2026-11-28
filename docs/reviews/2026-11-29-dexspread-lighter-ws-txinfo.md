# 代码审查记录：修复 Lighter 私有 WS 下单 tx_info 格式

- 基准提交：`8c3c23d`（`v0.126.0`）
- 目标版本：`v0.126.1`（回滚版本：`v0.125.0`）
- 风险等级：**R3**（涉及实盘 WS 下单参数构造与发送前失败回退边界）
- 对应模块文档：[docs/dexspread.md](../dexspread.md) 第 29 节、[docs/live-results.md](../live-results.md)

## 1. 改动文件清单

- `src/varlighter/lighter-private.ts`：`LighterPrivateStream.sendTx` 在发送前校验 `typeof txInfo === 'string'`、`Number.isSafeInteger(txType) && txType >= 0` 以及合法 JSON 对象文本（否则返 `{ kind: 'unavailable' }` 退回 HTTP），并将已校验的 `txInfo` 作为 JSON 对象直接嵌入 `data.tx_info`（与 Lighter WS 协议一致，区别于 REST `/api/v1/sendTx` 的 JSON 字符串）。
- `test/dex-orders.test.ts`：覆盖 `data.tx_info` JSON 对象与真实回包格式 `{ type: 'jsonapi/sendtx', id, code: 200 }`，以及 `not-json`/`[]`/`{bad`/`{"a":1}{}` / 非整数 / 负 `txType` / 首尾空白去噪与 `createLighterTrader` 非法 `txInfo` 自动退回 HTTP `/sendTx` 路径。
- `docs/dexspread.md`、`docs/live-results.md`：更新第 29.1 节说明及 `v0.126.0` / `v0.126.1` 实测进展。

## 2. 独立审查与闭环结论

- 独立只读 R3 审查结果：**P0 = 0，P1 = 0，P2 = 1，P3 = 1**（全仓仅此一处 `jsonapi/sendtx` 调用点；L039/L212 发送前与已发送边界、L207 脱敏边界通过）。
- P2（补齐 `JSON.parse` 捕捉、非线性整数 `txType`、去空白与 `trader.place` 退回 HTTP 端到端用例）与 P3（收紧 `typeof txInfo === 'string'` 与 `Number.isSafeInteger(txType) && txType >= 0`）均已同批修复并重验通过，全部闭环。

## 3. 验证证据

- `pnpm check`：通过（最终改动后运行）。
- `node --test --test-reporter=dot test/dex-orders.test.ts test/dex-fast-pipeline.test.ts test/dex-order-bench.test.ts test/varlighter.test.ts`：全通过（最终改动后运行）。
- 待上线复测：`v0.126.1` 在真实 Lighter / RH 账户上重新执行下单测速，核对 `21501` 消失与 `wsSendHits`（已记入 [docs/live-results.md](../live-results.md)）。
