# 期权净价限制手续费口径与 AI 提案失败后重试 代码审查记录

- **日期**：2026-12-07
- **目标版本 / 回滚版本**：`v0.199.1` / **`v0.199.0`**（`b991f5d1`，`sudo bash install.sh --version v0.199.0`；不改配置与数据库，恢复为「可执行」且 `taskId` 为空的提案是旧版本的合法状态）
- **风险等级**：**R3** — 改动下单路径的净价预留口径（`reserveNet`）与 AI 提案的执行状态回退。
- **审查方式**：作者自审 + 两轮独立只读审查（`r3-reviewer` 子代理，每轮新开，只给差异范围、`docs/code-review.md` 与待核查重点）。
- **变更范围（基线 `origin/main = b991f5d1`，`v0.199.0`）**：`src/options/engine.ts`、`src/options/ai-service.ts`、`src/service/options.ts`、`web/src/options-form.ts`、`web/src/OptionsPage.tsx`、`test/options.test.ts`、`test/options-ai-http.test.ts`、`test/options-ai-service.test.ts`、`test/options-ai-form.test.ts`、`docs/options.md`、本记录。

## 一、起因

AI 提案开仓任务 `142f5e7507c14790`（买 0.05 `BTC-29JAN27-48000-P`、卖 0.05 `BTC-29JAN27-38000-P`）在发单前被净价限制拦下，交易所无委托。计划确认时指数 46695.78、估算净价 −193.9008734，确认框默认限制 −193.9009；下单检查时指数 46713.11，估算手续费多 0.00052 USD，净价 −193.9013933 低于限制。提案随后停在「已提交执行」，不能再带入下单。

## 二、已核实内容

1. **净价预留只在指数一项上放宽（D1/D4）**：`reserveNet` 的手续费指数固定为 `task.feeContext.index`；`priceBound`、`feePriceCeiling`、费率与封顶比例仍单调。放宽幅度为 费率 × 指数涨幅 × 数量（每腿），并受 `min(费率 × 指数, 封顶 × 价格)` 约束。开仓、平仓、IOC 兜底都经 `reservePrice → reserveNet`；重启恢复的任务不再进入预留；风险与保证金预留仍用当前指数。`reserveNet` 只对本进程 `startTask` 创建的任务执行，其 `feeContext` 来自校验过指数大于 0 的 `feeContext()`。
2. **默认限制取整（D1/D6）**：开仓 floor、平仓 ceil、4 位小数；结果都能通过 `startBody` 的格式校验；放宽不超过约 2e-4 USD；浮点误差造成的偏严小于引擎的 `EPSILON`。
3. **`failed` / `stopped` 等价于无成交且无未决委托（D1/D3）**：`finishTask` 先要求该任务全部委托为终态且永续对冲不在未决状态（否则为 `recovery_needed`，不触发回调），再要求各腿累计成交（含 IOC）为 0。永续对冲只在期权有成交时发出。再次确认时仍有 `requireIdle`、跟踪持仓检查、`recheckCustomProposal`、计划 30 秒有效期与 `plan_used`；记入委托日志的成交都会写入跟踪持仓，误恢复的提案开仓会被 `strategy_open` 拒绝。
4. **顺序与竞争（D2）**：`reopenUnfilled`、`markExecuted` 与提案落库都是同步段；再次执行后提案的 `taskId` 变为新任务号，旧任务的补扫不匹配；回调在 `save()` 与 `announce()` 之后、带 `try/catch` 执行。

## 三、审查发现与处置

| 轮次 | 级别 | 位置 | 摘要与处理 |
| --- | --- | --- | --- |
| 第 1 轮 | P2 | `src/options/ai-service.ts` `reopenUnfilled` | 只看最新一条记录；新分析被判为无效时不会取代旧提案，旧提案失败后仍恢复不了 → 已改为按任务号在最近 5 条里定位，且其后的记录全为无效时才恢复，补测试 |
| 第 1 轮 | P2 | `src/service/options.ts` 启动补扫 | `listProposals` 不在失败保护内，AI 库查询出错会让期权模块启动失败 → 已把 `reopenUnfilled` 的读写整体放进 `safeStoreWrite` |
| 第 1 轮 | P2 | 测试 | 反向断言不足 → 已补：任务完成后提案保持「已提交执行」、`endedUnfilled` 对全部九种任务状态的判定、任务号不匹配与已有更新提案时不恢复、其后只有无效提案时恢复。**登记未补**：用户停止后恢复、启动补扫、平仓提案恢复、回调抛错的端到端用例 |
| 第 1 轮 | P2 | 提交信息与审查记录 | 测试无执行证据、无审查记录 → 分支 CI 已跑，本记录已写 |
| 第 1 轮 | P3 | `engine.ts` `reserveNet` 注释 | 「never relaxed」不再对指数成立 → 已改注释 |
| 第 1 轮 | P3（登记） | `engine.ts` 对账路径的 `finishTask` | `save()` 抛错时回调不执行，且本进程内不会补发；提案停在「已提交执行」直到下次启动补扫。属既有结构，本次不改 |
| 第 2 轮 | 复核（`P0=0, P1=0`） | `9c450d03..6e76717e` | 确认第 1 轮四项修复成立：恢复后不会出现两条可执行提案，不会恢复已被取代的提案，窗口外漏掉时方向保守，`reopenUnfilled` 不向外抛 |
| 第 2 轮 | P2（登记） | 测试 | 未直接覆盖：AI 库读写抛错时只记日志、目标提案在最近 5 条之外时不恢复、较新记录为已忽略或已取代时不恢复。登记，后续补 |
| 第 2 轮 | P3 | `docs/options.md`、测试注释 | 文档对恢复条件的表述与实现有出入、未写 5 条窗口，测试注释过时 → 已改 |
| 第 2 轮 | P3（登记） | `ai-service.ts` `reopenUnfilled` | 因窗口或较新记录而跳过恢复时没有日志，本次不加 |

## 四、验证证据

- **已运行**：
  - `pnpm check`：通过
  - `pnpm build:web`：通过
  - 分支 CI（首轮提交 `9c450d03`）：<https://github.com/hxx344/trading-platform/actions/runs/47700818252> 全部通过
  - 分支 CI（修复审查意见后）：<https://github.com/hxx344/trading-platform/actions/runs/47701553610>（提交 `6e76717e`）全部通过；其后只改了文档、本记录与一处测试注释
- **未运行**：
  - 本机测试（按约定在 GitHub CI 上跑）
  - 浏览器页面验证：页面只改确认框默认值的取整，由 `test/options-ai-form.test.ts` 覆盖
  - 真实 Bybit 账户上重新带入同一提案开仓
