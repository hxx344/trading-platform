# CrossEx 逐合约调整杠杆

2026-12-29，R3。按 [模块规则](../crossex.md#按合约核对跨组合杠杆冲突2026-12-29r3) 核对同账户多组合、杠杆与预留保证金。首审固定 `95238cb8..558a74e8`，后端资金边界与页面分开独立只读审查。复审只取 `558a74e8..b3fa0f83`、直接调用方和对应测试。交易边界另按 Codex Security 的固定差异风险审查核查。

涉及 `src/crossex/{ledger,leverage-conflicts,pair,portfolio-risk,portfolio,service,types}.ts`、`web/src/crossex/{CrossExAccountPanel.tsx,crossex-form.ts}`、`test/crossex-portfolio.test.ts`、`web/test/crossex-portfolio.test.mjs`、`web/browser/crossex-{fixture.mjs,portfolio.test.mjs}`、模块说明和索引。没有变更权限、外部交易协议或数据库表结构。

## 审查意见与处理

首审发现 3 项 P1 和 3 项 P2。增量复审逐项核对以下修复和对应失败断言，确认全部闭环，无新增 P0、P1 或 P2。增量 `git diff --binary` 的 SHA-256 为 `4af0c191b6b5f27a9444a6d0bebff0d6ce876502df357a3ff409c287876fcc5a`。

| 等级 | 触发条件与影响 | 修复和复现证据 |
| --- | --- | --- |
| P1 | 多组同时未决，命令裁剪只保护第一笔，第二笔可以被误封存 | 两笔未决后写入 510 条历史并触发裁剪，首审版重启后第二笔为 `unknown`。改为在事务内保留全部未决原号，检查两笔受理、重放、封存和异载复用拒绝。 |
| P1 | 并发提交直接抛错，拒绝缺少持久决定，页面无法显示原因 | 首审版第二笔状态为 `unknown`。改为通过同一命令入口核验会话和原号再记录拒绝。测试同号继续拒绝，浏览器显示原因且可用新号提交。 |
| P1 | Binance KORU 位于第一腿时误选对侧 EWY 行情 | 首审版错报须切换空腿。改用完整合约选行情，同所和跨所两种组合均按 KORU 标记价计算增量。 |
| P2 | 账户投影失败时看不到冲突 | 保留相关组合提示，隐藏杠杆提交。手机替身断言账户离线时的只读状态。 |
| P2 | 通用带仓腿在保证金不足时仍可提交 | 表单区分真实账户限制和他组杠杆未决。初始保证金增量 30、可用 20 时禁用，足额时放行，仍由服务端核实。 |
| P2 | 其他组已预留导致余额不足，未说明来源 | 缺口可由预留解释时标出组合。测试 BTC 预留 30 后 KORU 的降杠杆被拒绝，普通余额不足仍给原提示。 |

## 验证

- Windows 原生 `pnpm check`、`pnpm build:web`、`git diff --check` 通过。早期测试发现内部保证金字段进入未决回执，已恢复原有字段并验证重新绑定和重启。测试中的 Promise 写法已适配仓库 TypeScript 目标。
- 首审前执行组合、执行器、账户分仓、交接、表单和请求回归 256 项通过。修复后用 `node --test` 重跑 `test/crossex-{portfolio,portfolio-account,portfolio-handoff}.test.ts` 与 `web/test/crossex-{form,portfolio,write}.test.mjs` 共 121 项，另定向覆盖执行器、组合及表单的杠杆、裁剪、并发与预留 32 项。两组有重叠。
- 重新构建后运行 `web/browser/crossex-{portfolio,recovery,balance}.test.mjs` 共 13 项通过。逐腿冲突在 1280 和 390 宽度检查提示与布局，390 检查切换、单独修改和账户不可读，1280 检查并发写入拒绝和新号重提。无 CSP 违规或页面横向溢出。
- 使用隔离 SQLite、交易所替身和本机浏览器。未用 WSL、真实交易账户、服务器或部署入口。Linux 全量验收由正式提交的主线 CI 执行。

已核对正式版 `v0.409.0` 的九项附件。回退前停止新增操作，核清各组在途委托和未决杠杆，保留原账本及配置。回退不会更改交易所实际倍数。

## 发布前补验与拒绝提示复核

[原主线运行](https://github.com/hxx344/trading-platform/actions/runs/52483050256) 检出仓库超时，首次分片快照缺失。自动重试未能重建快照。[同一提交补验](https://github.com/hxx344/trading-platform/actions/runs/52484344669) 发现两项同组并发断言失败，`v0.409.1` 未发布，保留原标签。原先按名称选择的定向用例漏掉这两项，补验后改跑整个执行器测试文件。

- P2，同组连接或杠杆操作在途时，另一个编号的杠杆请求提示为其他组合忙。拒绝已持久化，提示没有说明本次未派发。Windows 原生在 `0be8403f` 复现两项失败。
- 增量 `0be8403f..670c829d` 仅调整拒绝文案及断言。`src/crossex/portfolio.ts` 和 `service.ts` 共用 `portfolio-policy.ts` 的提示，`web/src/crossex/crossex-form.ts` 通过已有白名单接收。`test/crossex-execution.test.ts` 断言同组拒绝和重启后原号重放，原有跨组断言继续检查组合与原因。
- `pnpm check`、`pnpm build:web`、`git diff --check` 通过。执行器、组合、分仓、交接、拒绝提示契约、表单和写入共 261 项通过。重新构建后上述 13 项浏览器测试通过。未接入实盘或部署服务器，回退仍为 `v0.409.0`。
- 独立复核同组拒绝、异组提示、白名单及重放时发现另一项 P2。三笔同时到达，第一笔在写入账户，第二笔正在记录拒绝，第三笔可能把第二笔所属的组误认作写入方。`test/crossex-portfolio.test.ts` 新断言在 `670c829d` 复现误指 ETH 组合。
- 增量 `670c829d..3d5440c0` 在 `src/crossex/portfolio.ts` 只为识别写入来源排除正在记录拒绝的编号，保留查重、状态和封存保护。三笔并发测试检查在途与拒绝状态、同号重放、异载拒绝和最终实际派发目标。原生 `pnpm check`、杠杆及并发等 59 项、组合浏览器 7 项通过。前端未改动，复用上次构建。
- 本轮独立只读复审确认提示归因问题已解决，原号重放、封存和账户派发互斥未变。无新增 P0、P1、P2。
