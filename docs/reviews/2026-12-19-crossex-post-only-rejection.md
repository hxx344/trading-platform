# CrossEx Post-Only 拒单识别、有界入场重挂与安全错误码留存审查记录

- **日期**：2026-12-19
- **等级**：R3（涉及 CrossEx 挂单拒单分类与入场重试状态机）
- **基线 / 回滚版本**：`v0.328.0`（`e038294b`）
- **首审提交**：`873284f7`
- **审查结论**：首审结论为「可合入」（无 P0/P1，3 项 P2、2 项 P3、1 项待核实）；同批已修复全部 3 项 P2 及时钟回拨 P3 加固，并提交增量复核。

## 问题与处置

| 级别 | 位置 | 问题与处置 |
| --- | --- | --- |
| P2 | `docs/crossex.md:6` | 测试文件清单误写 `crossex-ws.test.ts` 而漏列 `read-token.test.ts`。已修正并同步补充前缀匹配边界与待核实别名说明。 |
| P2 | `src/crossex/client.ts` | `orderRefusal` 新增 `LABEL[:\s]` 前缀匹配后同时作用于同步 HTTP `post()` 与 WS `command()`，对 `LIQUIDITY_LABELS`（`fatal: false`）放宽了前缀面。已收紧为 `allowPrefix = false` 默认仅精确匹配，仅终态 `parseOrder`（已验证 `FAIL`/`REJECT` 且 0 成交）开启 `allowPrefix = true`。 |
| P2 | `test/crossex-{client,rpi}.test.ts` | 补充失败路径断言：`FAIL` 留存安全 `rejectionCode`、超 64 字符与超 8 段标签过滤、同步 HTTP 422 流动性前缀保持结果未知、WS `place_order` 在 `IOC`/`MARKET` 与 `100004`/`100007` 下保持 `OrderEvidence`、`CANCELLED`/`REJECT` 混合反弹共享 3 次上限、`withdrawing === true` 遇 Post-Only `REJECT` 0 重试立即暂停。 |
| P3 | `src/crossex/rpi.ts` | 反弹时间窗补齐 `elapsed >= 0 && elapsed <= MAKER_POST_ONLY_BOUNCE_WINDOW_MS`，防止时钟回拨放宽 2 秒窗口。 |
| P3 | `src/read-projections.ts` | `rejectionCode` 未二次校验格式；当前唯一生产写入源为 `client.ts`（`SAFE_REJECTION_CODE`）且前端 JSX 自动转义，无泄漏路径，登记保留。 |

## 待核实与未运行

- 除 `ORDER_POC_IMMEDIATE` 外其余 8 个 Post-Only 别名尚未经真实 Gate CrossEx 实盘回报验证（最坏仍受 0 成交、`REJECT`、最多 3 次有界重挂且不切换模式约束）。
- 历史订单 `2245258926629632` 的原始 `row.reason` 未保存在本地状态或日志中，无法事后追溯具体字符串。
- 全量 `pnpm test` 交由 Linux CI 执行。
