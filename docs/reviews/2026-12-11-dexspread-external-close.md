# 2026-12-11 DEX 价差：实盘关闭后交易所手动平仓自动结束记录、持仓表只列两腿合计（R3）

- 方案与回滚：[docs/dexspread.md 第 80 节](../dexspread.md#80-实盘关闭后交易所手动平仓自动结束记录持仓表只列两腿合计r3回滚版本-v02570)，回滚版本 `v0.257.0`。
- 范围：`src/varlighter/live.ts`（`reconcile()`、`closeExternally()`、`finish()` 事件文案）、`web/src/varlighter/VarLighterLive.tsx`、`varlighter-form.ts`、`VarLighterPage.tsx`、`varlighter.css`、`test/dex-live.test.ts`、`web/test/varlighter-form.test.mjs`。

## 首轮独立审查（`r3-reviewer`，主档）

范围：首个功能提交（变基前 `561685ba..eba57732`）。

| 级别 | 发现 | 处理 |
| --- | --- | --- |
| P1 | 判定「两腿已平」未核对持仓原账户指纹；凭据换成别的账户时，新账户为零会误结束仍在旧账户上的持仓 | 已修：`ok` 条件加 `!bindingProblem(position, currentKeys)`，不符整组按对不上处理；补测试 |
| P2 | 两轮确认可能用同一份账户快照；早退路径不清确认键 | 已修：记录各场所读数时刻，第二轮须全部更新；每轮开头清空、早退即重新计 |
| P2 | 缺失败场景测试（换账户、同一快照、保存失败续做） | 已补「外部平仓判定的失败场景…」用例 |
| P3 | 估价报价未查时效与买卖价合法性；事件文案误写「按限价估」；文档 `otherExpectedEntropy` 与「同样保守」不实 | 已修 |
| P3 | 合并行不汇总其余各笔备注与在途订单 | 登记不做（第 80.3 节） |

## 增量复审（`r3-reviewer`，轻量档）

范围：修复提交。结论：P1、两项 P2、P3 均关闭，无新增 P0/P1/P2，满足合并门槛。新增 P3（登记）：报价暂不可用时当轮即以「只计已记录成交」结束，无法补估；更稳做法是有界次数内延后到下一轮。文档已写明当前行为。

## 结论

P0、P1 为 0；P2 已修；P3 已修或登记。
