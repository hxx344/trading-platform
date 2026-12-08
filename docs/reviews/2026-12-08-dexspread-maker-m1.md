# DEX 价差：预测型 Entropy ALO 挂单 M1（观察模式模拟盘与独立页签）独立 R2 审查记录

- **日期**：2026-12-08
- **目标版本与回滚基线**：目标正式版 **`v0.217.0`**（修正 `v0.216.0` CI 检出的 `binance-scalp-feed.ts` `top`/`topAt` 返回契约兼容性），回滚基线 **`v0.215.0`**（`4ad2ddf5`）。
- **变更范围与提交链**：
  - **方案定案**：`8f3ff17e`（`docs/dexspread.md` §66 路线 B 定案与 M1 实施约束）；
  - **实施基线（`R1_SHA`）**：`ec884d65`（已变基至 `origin/main` `4ad2ddf5`，含 `src/varlighter/maker-{types,signal,paper,engine}.ts`、`binance-scalp-feed.ts`、`feeds.ts`、`entropy-cost.ts`、`store.ts`、`views.ts`、`engine.ts`、`src/dex/{host,http,trade-commands}.ts`、`src/{read-token,read-view}.ts`、`tools/mcp/readonly.ts`、`web/src/{route-parse,varlighter/*}.ts|tsx`、`scripts/dev-varlighter.ts`、前后端单测与文档）；
  - **一轮整改（`FIX1_SHA`）**：`b5b99a22`（原审修复基线）；
  - **二轮整改（`FIX2_SHA`）**：`091090c2`；
  - **审查记录与 CI 修复发布**：见本记录、`fix(varlighter): 保持 binanceFeed top/topAt 契约`（CI 失败收敛）与 `chore(release): v0.217.0`。
- **风险等级**：**R2（中风险）** — 新增 DEX 价差子模块、`mode: 'observe'` 高保真模拟盘、SQLite `maker_orders`/`maker_trades` 遥测持久表、只读 API/MCP 与 `#/varlighter/maker` 页签；**M1 阶段前后端与校验器均强制拒绝 `mode: 'live'`，不接入任何实盘私钥、签名器或真实下单通道。**

## 一、三轮独立只读 R2 审查发现与闭环清单

| 轮次与范围 | 检出统计 | 级别与位置 | 问题摘要 | 修复提交与复核状态 |
| --- | --- | --- | --- | --- |
| 第 1 轮全量 (`origin/main..53c1b48a` / 变基后 `ec884d65`) | 0 P0 / 3 P1 / 6 P2 / 3 P3 | **P1-1** `src/varlighter/maker-paper.ts:1085-1090` | 紧急强平请求撤在途 `activeClose` 后未等 500ms 撤清即同步删仓，并发期内被穿会双重平仓并产生孤儿对冲 | `b5b99a22` 修复：存在 `activeClose` 时仅发撤单并 `return null` 等待撤成后再强平，被穿走正常平仓对冲（二轮核定闭环） |
| 第 1 轮 | 同上 | **P1-2** `src/varlighter/maker-paper.ts:1078,1087,1091` | 紧急减险违反 L084：共用开仓 `maxQuoteAgeSec`（5s）且无冷却连续自增 `closeRetries`，毫秒级耗尽 5 次后永久失效且无 `halt` | `b5b99a22` 修复：与开仓解耦设 60s 独立门槛与 1s 退避冷却，5 次失败置 `halt` + 关停总开关 + 写事件，入发送边界或 `updateConfig({ on: true })` 清零（二轮核定闭环） |
| 第 1 轮 | 同上 | **P1-3** `web/src/varlighter/VarLighterMaker.tsx:79-84,138-154` | 停机确认弹框等待期间 `sessionRef.current` 被后台 2s 轮询覆盖，可能越过 L202 关停新会话 | `b5b99a22` 修复：点击停机冻结 `snap = { sessionId, mode, on }`，`afterConfirm` 校验一致否则弹窗警示，提交固定发送 `snap`（二轮核定闭环） |
| 第 1 轮 | 同上 | **P2-4 ~ P2-9**、`P3-11/12` | Lighter 单侧深度不足未豁免 `minQuoteLifeMs`；`updateConfig/stop/resetPaper` 写库失败未回滚内存；重启 `pendingHedges` 缺费率/未收敛遗留非终态订单；`stepMarkouts` 未检报价新鲜度；`telemetry` 不接受 `limit=0`；遥测配对筛选与空白项；补充前后端与 1280/390 浏览器回归 | `b5b99a22` 修复：单侧深度不足立即撤；`sim.snapshot/restore` + 队列还原；`reconcileStaleMakerOrders` + `entryLighterTakerFeeBps` + `backfillMakerOrderHedge`；`maxQuoteAgeSec` Markout 门禁；`limit=0`；前端合并选项与校验 `symbol`；补 4 组高保真单测与 `web/browser/varlighter-maker.test.mjs`（二轮核定除 P2-5 外全部闭环） |
| 第 2 轮增量 (`53c1b48a..48fc45b6`) | 0 P0 / 0 P1 / 1 P2 / 1 P3 | **P2** `src/varlighter/maker-engine.ts:840-888` & **P3** `maker-paper.ts:678` | `withDbAtomicity` 在无 `command`（如 HTTP 纯停机降级或直调）路径未套内层 `store.writeLiveTransaction`，多步写库前半步已落盘时后续失败无法整事务回滚；正常平仓顺手清理 `emergencyLastRetryAt` | `091090c2` 修复：在 `writeDexChange` 内层包裹 `store.writeLiveTransaction`（借助 `durableTransaction` 重入保护对有 `command` 路径零副作用）、补齐 `closePositionWithLegs` 清理，并新增无 `command` 多步写库失败整事务回滚测试 |
| 第 3 轮增量 (`48fc45b6..89f45a66`) | **0 P0 / 0 P1 / 0 P2 / 0 P3** | — | 逐项核实 `updateConfig`/`stop`/`resetPaper` 双端原子事务、`emergencyLastRetryAt` 清理与 `test/dex-maker-paper.test.ts` 11/11 实跑通过 | **PASS** — 全部阻断与应修项清零 |

> 注：首轮 P3 第 10 项（`checkFillOnBook` 同价加单后撤单造成的队列消耗近似）属观测模拟器固有 L2 快照无逐笔成交明细的边界限制，按 M1 观察盘模型设计保留，不影响实盘（M1 无实盘路径）。

## 二、验证与发布前检查结果（`v0.217.0` 全量复跑）

- **类型检查与构建**：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过；`pnpm build:web` 通过。
- **后端、只读鉴权、IPC、MCP 与 CSS 专项单测**：
  - 全部 32 项 `test/dex-*.test.ts`（含修正后的 `test/dex-binance-scalp-feed.test.ts`、`test/dex-scalp-telemetry.test.ts` 与新增 `test/dex-maker-{signal,paper}.test.ts`）、`test/read-token-dex.test.ts`、`test/read-redact.test.ts`、`test/executor-modules.test.ts`、`test/read-token.test.ts`、`test/read-view.test.ts`、`test/web-css.test.ts`、`test/mcp-readonly.test.ts` 全部通过。
  - Windows 本机运行 `test/web.test.ts` 时，仅 `symlinkSync` 用例因普通用户权限触发 `EPERM`，其余用例通过；完整 `test/web.test.ts`、`install.sh`、systemd 与 ShellCheck/Watch 等 Linux 平台验证以 GitHub Actions Linux CI 结果为准（已明确禁止通过 WSL 兜底验证）。
- **前端表单与浏览器验收**：
  - `web/test/varlighter-maker-form.test.mjs`、`web/test/varlighter-form.test.mjs`、`web/test/varlighter-scalp-form.test.mjs`、`web/browser/varlighter-maker.test.mjs`、`web/browser/loading.test.mjs` 全部通过；
  - 真实生产包 CSP 下（`1280×800` 与 `390×844`）零控制台错误、零未捕获异常、零 CSP 违规、零内联 `style=`、零 `<img>`、零横向溢出，双路由 `#/varlighter/maker` 与 `#/varlighter?tab=maker`、参数保存、M2 实盘禁用及确认弹框期间 L202 会话漂移拦截全部验证通过。
- **未运行范围**：真实 Entropy / Lighter / Binance 实盘账户私有接口与真实下单（M1 仅开放观察模式模拟盘）。
