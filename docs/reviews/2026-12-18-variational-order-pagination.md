# R2 审查记录 · Variational 委托多页分页 `next_page` / `object_count`

2026-12-18，基线 `6dc16acf`（`v0.317.0`），修复提交 `992ef52d` 及测试补充。

## 问题

Variational 网页接口 `/api/orders/v2` 在账户委托超过一页（场所每页 50 条）时返回 `pagination: { next_page: { limit, offset }, last_page: {...}, object_count }`，末页 `next_page: null`。旧代码把任何非空 `next_page` 判为「Variational 委托分页信息无效或不一致」。分时平仓累计委托超过一页后，开平仓预览读取失败；已发出的 Var 腿查单也拿不到终态，60 秒后转人工，Binance 腿因此没有对冲（任务 `9b45e480`，AAPLUSDT 平仓）。

## 改动

- `src/live/variational.ts` `orderPage`：`next_page` 为 `null` 记为无后页；为对象时其 `offset` 必须等于本页结束偏移且本页非空，记为有后页。`object_count` 与 `total` 同样核对，可为数字或纯数字字符串。两者与 `total`、`has_more`、`next_offset` 任一矛盾仍报错。持仓分页规则不变。
- `test/native-spread.test.ts`：补 Omni 两页正例（识别第二页外部挂单、原号查单命中）及 `next_page` 偏移、类型、缺 `offset`、空页、`object_count` 非法或矛盾等反例。

## 审查

- 等级：R2（委托读取解析，只放行原格式且仍 fail-closed，不改下单与对冲逻辑）。
- 独立只读审查：P0 = 0，P1 = 0，P2 = 0，P3 = 3。
  1. `[P3] 反例与字符串正例不足`：已修复。
  2. `[P3] last_page、next_page.limit 未交叉核对`：不影响判断，登记不做。
  3. `[P3] 若场所先分页后过滤导致某页不足 50 条，仍会报分页无效`：只会报错不会放行，待真实多页样本确认。
- 回滚版本：`v0.317.0`（`6dc16acf`），无库或配置迁移；回退会重新出现本缺陷。

## 验证

- 已运行：`pnpm check` 通过；`node --test test/native-spread.test.ts test/variational-send-fence.test.ts test/variational-oil.test.ts` 全部通过。
- 未运行：真实 Variational 多页委托接口；Linux 全套由 CI 执行。
