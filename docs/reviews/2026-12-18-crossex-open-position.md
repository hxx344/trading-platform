# CrossEx 统一开仓与平仓语义（支持已有归属配对持仓继续开仓）

2026-12-18，R3。回滚 `v0.309.0`（`e5d82e13`）。停止活动任务并核清在途批次、未决委托后可直接回退，无需改配置或迁移 SQLite 状态库。见[执行与恢复](../crossex.md)。

## 范围与方法

- 首轮独立只读高深度审查区间：`bbd38340..a7ec5b1f`（18 个文件，+564/-52，变基至 `v0.309.0` 后对应 `e5d82e13..eae06a57`），按 `docs/code-review.md` 顺序完成意图与同类路径核查及 D1–D7 全维度核验。
- 增量只读复审区间：`a7ec5b1f..d76ad7d6`（2 个文件，+10/-2，变基后对应 `eae06a57..b3400c93`），核验首轮唯一 P2 修复闭环、共享契约与回归测试。
- 变更范围：`src/crossex/{types,guards,pricing,service,execution,rpi}.ts`、`web/src/{crossex-form.ts,use-crossex.ts,CrossExPage.tsx,CrossExMarket.tsx,CrossExAccount.tsx}`、`test/crossex-{pricing,execution,rpi}.test.ts`、`web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs`、`docs/crossex.md`、`README.md`。无新增路由、数据库表结构变更或部署脚本改动。

## 首审与增量复审结果

首轮无 P0、无 P1，发现 1 条 P2 与 2 条 P3。

| 等级与编号 | 触发与影响 | 处置与验证 |
| --- | --- | --- |
| P2 1 | `web/src/use-crossex.ts:73` 预览失效 `useEffect` 未监听 `state?.revision`，跨标签页执行不改 `job.id` 的账本写操作（如外部全平交接或调杠杆往返）后，旧预览不会随轮询立即清空（服务端仍按 `revision` 拦截，不造成误下单） | 已在 `d76ad7d6` 将 `state?.revision` 加入依赖；`web/browser/crossex.test.mjs` 新增跨标签页调杠杆递增 `book.revision` 并断言 `.cx-preview` 自动隐藏的回归用例，增量复审确认闭环 |
| P3 1 | `src/crossex/pricing.ts:311-312` 已有持仓且交易所 `positionMaxLeverage` 无效（`null`）时，`margin()` 已推入错误拦截开仓，但 `Margin.maxLeverage` 仍保留档位倍数 | 保留现状：不改 `Margin` 非空字符串接口，错误条已明确提示「持仓杠杆上限无效，请刷新后核对」 |
| P3 2 | `src/crossex/service.ts:438-440` `start` 的持仓一致性校验位于 `item.revision !== book.revision` 之后，正常路径先由 `revision` 拦截 | 保留作纵深防御 |

## 已核实的关键路径

- **语义与同类路径**：`src/crossex/` 与 `web/src/CrossEx*` 统一为「开仓」与「只减平仓」，覆盖 `preview`、`start`、`executeBatch`、`executeRpi`、`trackRpi`、`checkHedge`、`control`（`resume`/`pause`/`stop`/`reconcile`/`handoff`/`archive-missing`）、`leverage`、`setup`、`state` 及前端全部组件。
- **合并与增量风控口径**：已有归属配对持仓继续开仓时，`notional`、`tier`、`positionIM`、`positionMM` 与 `maxLeverage`（含 `positionMaxLeverage`）按 `base + plan.qty` 合并核对；`orderIM`、`capacity`、盘口深度/滑点/价差与 `requiredMargin`（含跨档精确增量 MM）仅按本次新增或剩余计算；低价差等待（`waitForSpread`）在已有配对持仓下恢复可用。
- **RPI 跟踪与状态机兼容**：`Job.startOwned?: string` 仅在非零起仓开仓时写入，空仓开仓、平仓及旧版账本默认按 `'0'` 处理；`executeRpi` 透传 `startOwned` 给 `trackRpi`，完整校验总量上限、异腿、`covered >= base`、持仓杠杆上限与转换/对冲保证金。
- **安全与资金边界**：外部仓位、异空腿持仓、残腿、未决杠杆期间开仓均在前后端双层拦截；首次绑定/移除连接、`archive-missing` 与 `handoff` 保持三腿全空硬约束；前端 `refusalHints` 白名单与后端 409 拒绝文案精确一致。

## 验证

- **已运行（Windows 原生）**：
  - 基线 `a7ec5b1f`：`pnpm check`（通过）、`pnpm build:web`（通过）、`git diff --check`（无问题）、`node --test --test-reporter=dot test/crossex-{books,client,execution,history,pricing,rpi,setup}.test.ts web/test/crossex-form.test.mjs`（全部通过）、`node --test --test-reporter=dot web/browser/crossex.test.mjs`（8 项通过，1280 / 390 视口）。
  - 增量修复 `d76ad7d6`：`pnpm check`（通过）、`pnpm build:web`（通过）、`node --test --test-reporter=dot web/browser/crossex.test.mjs`（8 项通过，含跨标签页清空预览回归断言）；后端及表单测试复用基线 `a7ec5b1f` 结果（后端代码未变更）。
  - 变基至 `v0.309.0`（`e5d82e13`）后重验（`b3400c93`）：`pnpm check`（通过）、`pnpm lint:ts`（0 违规）、`pnpm build:web`（通过）、`node --test --test-reporter=dot test/crossex-{execution,pricing,rpi}.test.ts web/test/crossex-form.test.mjs`（全通过）、`node --test --test-reporter=dot web/browser/crossex.test.mjs`（8 项通过）。
- **未运行**：真实 Gate CrossEx 账户实盘开仓、真实交易所私有流与服务器部署；未使用 WSL；Linux 全量回归与打包发布由主线 CI 和发布工作流完成。
