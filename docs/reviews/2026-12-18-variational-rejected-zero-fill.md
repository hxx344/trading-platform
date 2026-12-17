# R3 审查记录 · Variational 无累计成交字段的拒单按零成交结清

2026-12-18，基线 `c0fd899f`（`v0.307.1`），首审 `R1_SHA = d87ea695`，修复 `FIX1_SHA = b468ca2b`，发布前合为一个提交。

## R3 变更前四项说明

1. **用户可见行为**：原生跨所套利中，Variational 查单读到原始状态 `rejected`（如 Omni 的 “Max slippage exceeded”）、且 `filled_qty`/`executed_qty`/`filledQty` 一个也没有时，委托按零成交终态结清。在 60 秒收尾等待期内读到的，首腿任务以「首腿未成交」失败，不发对冲腿，释放锁，自动规则无结束码转复核；已超时转人工的任务只结清委托，仍保持人工核对与锁。此前这类回报一律报「缺少可核对的累计成交数量」，只能人工处理。
2. **影响面**：只改 `src/live/variational.ts` 的 `parseOrderRow`，新增末位参数 `origin`。只有查单路径（`query()` 内的 `parse`，供 `lookupKnownOrder` 与 `lookupLegacyOrder`）传 `'history'` 时才推断零成交；`place()` 即时回执保持原状，同形拒单仍只保存原号、返回受理。不改库结构、配置、传输白名单与其他连接器。
3. **失败路径与回滚**：数量字段存在但为 `null`、空串或非法，以及零成交却带非零成交均价时仍判读取失败；`failed`、`canceled`、`expired`、`pending` 等缺量仍判核对失败并保留原号。已落库正成交后读到无量拒单视为累计回退，保持读取失败；争议成交须两个独立来源足量一致，零不能结案。**回滚版本**：`v0.307.1`（`0cbc84f8`），无库或配置迁移，`rejected` 是既有委托状态，旧版本可读回；回退后无量拒单恢复为转人工。
4. **本次不做**：不放宽 `failed`、`canceled`、`expired`、`pending`；不在结清前核对账户仓位（见登记 P2）；不透传 `reject_reason`（见登记 P3）。

## 范围与审查方式

- **文件**：`src/live/variational.ts`、`test/variational-send-fence.test.ts`、`test/native-spread.test.ts`、`docs/native-spread.md`、`docs/live-results.md`、本文件。
- **首审**：独立只读 `r3-reviewer`（高深度档），范围 `origin/main..d87ea695`，读 L039 L054 L091 L092 L093 L212，核对 L084 L095 L100 L110。
- **增量复审**：新开只读 `r3-reviewer`（轻量档），范围 `d87ea695..b468ca2b`。

## 审查结论与处置

首审 P0 0、P1 0、P2 2、P3 3；增量复审 P0 0、P1 0、P2 0、P3 1。满足 R3 合并门槛。

已核实：所有调用路径下已有成交不会被无量拒单改判为零（累计回退保护、争议路径、`compareTerminals`、旧原号精确匹配）；损坏数量与成交均价矛盾仍拒绝；拒单首腿 `failed` 无结束码、不对冲、解锁；Var 对冲腿被拒不补发并转人工，结局与此前相同但更快；`jobView` 的 `endCode` 无值时为 `null`；attention 任务继续核对，确认后解锁。

1. `[P2] 发布说明与实盘时序不符`：本次实盘 `pending` 超过 60 秒才拒单，修复后仍先转人工。**已修复**：文档与发布说明限定为「等待期内读到拒单才自动结束」；新增用例「Var 首腿 pending 超过收尾等待转人工后才拒单」验证保持 attention 与锁、委托零成交结清、零对冲、确认后解锁。
2. `[P2] 无实盘样本的即时回执拒单直接结案，且结清前不核对仓位`：**部分修复、部分登记**。推断仅限查单路径，即时回执同形拒单保持受理；新增回执与查单分别断言。结清前不核对账户仓位登记保留：这是交易所显式终态，现有解析已把「拒单带成交」视为矛盾。拿到真实拒单样本后复核。
3. `[P3] 文档措辞与测试注释`：已修复（`failed` 为终态；补充自动规则与对冲腿行为；注释说明拒单行形态为推断）。
4. `[P3] 弱断言`：已修复，改为断言 `status: 'failed'`、`endCode: null` 与原因文案。
5. `[P3] reject_reason 未透传到任务原因`：登记，不修。
6. `[P3] 超时用例依赖 120 个 1 秒 tick 越过截止与 60 秒宽限`（增量复审）：登记；CI 已通过，默认预算变大时需同步调整。

## 已运行

- `pnpm check`：`d87ea695` 与 `b468ca2b` 均通过。
- 分支 CI：`d87ea695` 运行 [50152741378](https://github.com/hxx344/trading-platform/actions/runs/50152741378) 通过；`b468ca2b` 运行 [50153830745](https://github.com/hxx344/trading-platform/actions/runs/50153830745) 通过（含新增两个执行器用例与回执/查单断言）。发布前合并为一个提交，代码与 `b468ca2b` 相同，只多本审查记录。

## 未运行

- 本机 Windows 定向测试（按约定只在 CI 运行）。
- 真实 Variational 账户复核：拒单行的原始状态拼写（页面显示 Rejected，原始 JSON 未导出）、即时回执拒单形态、`failed`/`canceled`/`expired` 字段形态，见 [live-results.md](../live-results.md)「原生跨所套利待实测」。
