# CrossEx 对冲拒单自动等价差补对冲、常驻持仓监控与双腿一键平衡

2026-12-18，R3。回滚 `v0.313.1`（`a151f99c`）。停止活动任务、核清在途未决委托并平齐或交接残腿后可直接回退，无需改配置或迁移 SQLite 状态库（`v0.313.1` 可安全忽略 `ledger.payload` 中新增可选字段 `pendingHedge`）。见[执行与恢复](../crossex.md)。

## 范围与方法

- 首轮独立只读高深度审查（双路并行：后端执行与安全边界 + 前端交互、契约一致性与浏览器验收）：区间 `a151f99c..69760c4b`（27 个文件，+2451/-160），按 `docs/code-review.md` 与 `.claude/agents/r3-reviewer.md` 完成意图与同类路径核查、D1–D7 全维度核验及 L039/L049/L054/L063/L084/L089/L091/L092/L093/L095/L100/L110/L204/L205/L206/L207/L212/L215/L218 对照。
- 二轮独立只读轻量增量复审：区间 `69760c4b..7fb11fda`（16 个文件，+488/-134），逐条核验全部 7 项 P1、9 项 P2 与 2 项 P3 闭环、共享契约直接调用方及失败路径回归测试，确认无需升级深审。
- 变更范围：`src/crossex/{types,client,pricing,guards,execution,rpi,ledger,history,service,module}.ts`、`src/security/step-up.ts`、`src/read-projections.ts`、`web/src/api.ts`、`web/src/crossex/{crossex-form.ts,use-crossex.ts,CrossExAccount.tsx,CrossExPage.tsx,crossex.css}`、`test/crossex-{client,pricing,history,execution,rpi}.test.ts`、`test/read-token.test.ts`、`test/security-audit.test.ts`、`web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs`、`docs/crossex.md`。无 SQLite DDL 变更或部署脚本改动。

## 首审与增量复审结果

首轮发现 0 P0、7 P1（后端 3 / 前端 4）、9 P2（后端 4 / 前端 5）、2 P3；全部在 `7fb11fda` 修复并补齐失败路径测试。二轮增量复审确认 **0 P0 / 0 P1 / 0 P2 / 1 P3**，满足合并门槛。

| 等级与编号 | 触发与影响 | 处置与验证 |
| --- | --- | --- |
| P1 1（后端） | L205 配额预留按 `!inBatch` 释放，导致首腿成交进入 `pendingHedge` 等待、自动补对冲重试或 `balance(hedge)` FOK 零成重试时幽灵占额叠加自锁（L084/L205） | 已在 `7fb11fda` 将 `executeBatch` 与 `balance` 释放条件收窄为无在途未知委托（`!job?.pending && !job?.ioc`），`executeHedgeTick` 减险补对冲仅做同标的冲突检查（`reserve=false`）；`test/crossex-execution.test.ts` 新增带 `$160` 真实配额上限回归验证 |
| P1 2（后端） | 延迟补对冲最终片成交清 `pendingHedge` 后 `postHedge` 复读账户瞬时失败被误归为 `transientQuoteError`，造成 `inBatch=true && pendingHedge=null` 撕裂并误判「上批尚未结清」 | 已在 `7fb11fda` 在 `executeHedgeTick` 跟踪 `submitted` 标志，已发单后读失败明确转 `review` 提示持仓复核暂失败，入口 `matched` 分支同步增补实仓核验；`test/crossex-execution.test.ts` 新增故障复现与 `reconcile` 恢复测试 |
| P1 3（后端） | RPI 任务 `resume-hedge` 缺 `confirmMode`、补齐残腿后自动续挂新 RPI、`batches` 双重累加、`history.ts` 未配对 `koru-r-` + `koru-h-` | 已在 `7fb11fda` 为 `resume-hedge` 补齐 `mode` 与 `confirmMode` 及 Dual-FOK 余量 `gateLeverage` 校验；RPI 补齐残腿后转 `postMatchedStatus`（`paused`/`completed`）不自动续挂，`recordTerminal` `koru-h-` 排除 `mode==='rpi'` 重复累加，`history.ts` 支持 `koru-r-` 配对 `koru-i-`/`koru-h-`；`test/crossex-rpi.test.ts` 与 `test/crossex-history.test.ts` 新增回归 |
| P1 4（前端） | 常驻「当前持仓情况」KPI 卡片只看本地 `owned`，忽略 `hasMismatch`，实仓漂移或裸敞口时仍显示绿色已配对或空仓 | 已在 `7fb11fda` 于 `CrossExAccount.tsx` 对 `hasMismatch` 置 `pairTitle='实仓与本模块不符'`、`pairTone='down'`、展示实仓异常/残腿详情并禁用「填入平仓计划」；`web/browser/crossex.test.mjs` 新增双视口回归 |
| P1 5（前端） | `formatMarginRate` 过滤 `r <= 0`，持仓占保证金且权益归零/为负时把高危保证金率隐藏为 `—` | 已在 `7fb11fda` 移除 `r.lte(0)` 过滤；`web/test/crossex-form.test.mjs` 补齐 `0%` / `-12.5%` / `—` 断言 |
| P1 6（前端） | `positionMetrics` 汇总 `totalNotional` 时静默跳过缺名义且无对应标记价的腿，未标注残缺 | 已在 `7fb11fda` 新增 `notionalPartial` 并在 `CrossExAccount.tsx` 显式标注「（部分腿缺名义）」；`web/test/crossex-form.test.mjs` 补齐测试 |
| P1 7（前端） | `getBalancePreview` 漏校验 `unavailable`/`bindingVersion`/`strategy`/`reduceOnly`/`slippageBps`；`executeBalance` 确认后未复验 `balanceBarrier` | 已在 `7fb11fda` 于 `use-crossex.ts` 补齐预览契约校验与确认后 `balanceBarrier` 复检；`web/browser/crossex.test.mjs` 补测确认弹窗期间注入外部挂单拦截不发单 |
| P2 1–9 | 后端：同步 400/422 流动性拒单未走退避、`executeAcceptedBalance` 拒绝回滚移入 `reads.settle`、`balance` 安全方向收紧限价与 `hedge` 杠杆漂移校验、失败路径测试缺口（价格漂移、连续 10 次盘口故障封顶等）；前端：`web/src/api.ts` 漏登记 `crossex/balance-preview` 为只读查询、`<BalanceBox>`/`<Positions>` 默认 `'reduce'` 重置、`Progress` 按钮与提示一致、`refusalHints` 补全 409 白名单、单测与浏览器回归缺口 | 全部在 `7fb11fda` 修复并补齐对应单测与 Playwright 回归，二轮复审全部确认闭环 |
| P3 1–2（首轮） | `.cx-positions-panel .panel-body` 显式 `grid-template-columns:minmax(0,1fr)`；`.cx-balance` 按钮显式 `type="button"` | 已在 `7fb11fda` 一并修复 |
| P3 3（复审注记） | `src/crossex/execution.ts:118` 一键平衡 `koru-bh-` 补齐残腿分支 `job.batches++` 未排除 `mode === 'rpi'`，仅在 RPI 残腿走一键平衡补齐时令展示计数多加 1，不影响资金、状态机与对冲行为 | 登记留痕，非阻塞 |

## 已核实的关键路径

- **未知结果与原号护栏**：`submit()` 与 `executeAcceptedBalance()` 在网络超时、回包丢失、受理号冲突、证据冲突与查单未果时均严格保留 `job.pending` 原号并转 `review`，绝不自动重发（L039/L092/L212）。
- **自动等价差补对冲与 25/75 滑点**：双 FOK 价差余量按 25%/75% 倾斜给对冲腿并在首腿成交后按实际均价重算；价差等待期间 0 私有读与 0 账本刷写；同步 422 与异步终态非致命流动性拒单共用指数退避与 10 次封顶，连续 10 次盘口故障封顶，24h 到期保 `pendingHedge` 转 `review`；`v0.313.1` 遗留残腿任务可通过 `inferPendingHedge` 从 `lastOrders` 推断首腿均价续补或一键平衡。
- **鉴权、Step-Up 与脱敏**：`/api/crossex/balance` 与 `/api/crossex/balance-preview` 均校验登录会话；`/api/crossex/balance` 登记为 `force_unwind` 走二次认证与编号写恢复；`readTokenCrossExStateView` 显式剔除 `pendingHedge.batchId` 并保持白名单拒绝文本零密钥泄漏（L207/L215）。
- **CSP 与双视口页面**：前端全量零内联 `style=` 与硬编码颜色，常驻「当前持仓情况」与一键平衡在 1280 / 390 双视口通过布局与交互验收。

## 验证

- **已运行（Windows 原生）**：
  - 基线 `69760c4b`：`pnpm check`（通过）、`pnpm lint:ts`（0 违规）、`pnpm build:web`（通过）、`node --test --test-reporter=dot test/crossex-{client,pricing,history,books,setup,execution,rpi}.test.ts web/test/crossex-form.test.mjs test/read-token.test.ts test/security-audit.test.ts`（全部通过）、`node --test --test-reporter=dot web/browser/crossex.test.mjs`（9 项通过，1280 / 390）。
  - 增量修复 `7fb11fda`：`pnpm check`（通过）、`pnpm lint:ts`（0 违规）、`pnpm build:web`（通过）、`git diff --check`（无问题）、`node --test --test-reporter=dot test/crossex-{client,pricing,history,execution,rpi}.test.ts web/test/crossex-form.test.mjs web/test/api.test.mjs`（全部通过）、`node --test --test-reporter=dot web/browser/crossex.test.mjs`（9 项通过，1280 / 390）。
- **未运行**：真实 Gate CrossEx 专户实盘回报、`/positions` 扩展字段、实盘 FOK 拒单 `reason` 字段与 Linux 服务器部署；未使用 WSL；Linux 全量回归与安装测试交由分支 CI 与主线发布 CI 验证。
