# CrossEx 双腿对照与任务提示分级

2026-12-21，R2。起点 `09747452`，功能基线 `234a784f`，增量修复 `7f71e266`、`8bd3b261`。回滚至已发布的 `v0.345.2`，无需迁移配置和数据。按原流程停止任务、核清委托与持仓后再切换版本。

## 范围

- `web/src/crossex/` 下的 CrossExPage、CrossExPairBar、CrossExProgressPanel、CrossExTaskOverview、CrossExMarket、CrossExAccount、CrossExOrderRows、OpeningMargin、VenueMark、crossex-display、crossex.css 和 crossex-task.css。
- `web/browser/crossex.test.mjs`、`web/test/crossex-form.test.mjs`、[模块说明](../crossex.md)、[前端说明](../frontend.md)、[模块索引](../module-index.md)及本记录。

## 审查

作者自审并按 Codex Security 的变更风险标准在本地核对交易与权限边界。另由独立审查者分轮只读检查固定差异及直接调用点。任务标题保留计划，进度区分已配对量和通用任务主腿成交量。盘口档位只影响展示，导航未卸载草稿。服务端文本由 React 转义。未新增请求、写入、凭据处理或 CSP 例外，保留实盘确认、只读限制和未决恢复入口。

首轮 `09747452..234a784f` 发现 P1 一项、P2 两项，P0 为零。

| 编号 | 影响 | 修复和证据 |
| --- | --- | --- |
| P1-1 | 补对冲或一键平衡已发限价 FOK，腿卡可能仍沿用原计划 | `7f71e266` 优先用当前委托类型，等待补对冲也注明 FOK。浏览器覆盖普通 Maker 部成后等待、在途 FOK 与反向 IOC |
| P2-1 | 授权或挂单超时、第三腿或额外合约账实不符时仍可能折叠原号 | `7f71e266` 增加有效时限、账户与合约核对。单测覆盖到期边界、较短时限、OKX 和额外合约差异 |
| P2-2 | 未完成的高精度数量可能显示 100% | `7f71e266` 按 64 位精度计算后向下截断。`8bd3b261` 让原生进度、读屏与可见百分比复用结果。单测覆盖极小量、24 位小数、整笔完成与零分母，浏览器断言未完成时数值小于上限 |

第一轮增量复审 `234a784f..7f71e266` 确认 P1-1 和 P2-1 已修复，指出 P2-2 的原生进度仍有舍入差异。第二轮增量复审 `7f71e266..8bd3b261` 确认 P2-2 已修复。无未决 P0、P1 或 P2。

## 验证

- Windows 原生 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --check` 通过。
- `node --test web/test/crossex-form.test.mjs web/test/crossex-entry.test.mjs web/test/crossex-write.test.mjs test/web-css.test.ts` 通过 55 项。
- `node --test --test-timeout=90000 web/browser/crossex.test.mjs` 使用替身覆盖 25 个场景。首版全部通过。第一轮修复后 24 项一次通过，另 1 项写手机截图时报错，单独重跑并重新保存截图通过。第二轮只重跑开仓挂单在途和普通 Maker 部成后补对冲 2 项，均通过。检查 1280 和 390 像素布局、提示与 CSP，另验 320 像素任务及账户无页面横向溢出。
- 扩展检查 `node --test test/crossex-refusal-contract.test.ts test/web.test.ts web/test/audit-web-core-trade-fixes.test.ts` 通过 33 项。Windows 在 `test/web.test.ts:51` 创建符号链接时返回 `EPERM`，保留原用例交发布提交的 Linux CI 核验。
- 未在本地跑全量测试，未用 WSL、真实交易所、实盘账户或服务器。发布提交由主线 CI 与签名工作流把关。
