# 2026-12-30 CrossEx 账户费率、首批成本与整仓平仓估算审查

## 范围与结论

- 固定基线为 `0667deaa`（`v0.422.0`）。按 R3 在实施前写明[行为、失败路径、回退与范围](../crossex-cost.md)。功能提交 `97880b5d`，薄盘补充与首轮修复 `ab0c4ee4`，模拟表交互修复 `12ceaacf`。
- 涉及 `src/crossex/` 的 `client.ts`、`fees.ts`、`portfolio.ts`、`service.ts`、`types.ts`，`web/src/crossex/` 的 `CrossExExitEstimate.tsx`、`CrossExInsights.tsx`、`CrossExMakerAdvice.tsx`、`CrossExWorkbench.tsx`、`entry-costs.ts`、`exit-estimate.ts`、`use-crossex.ts` 和两份独立样式。测试涉及 `test/crossex-fees.test.ts`、`web/test/` 下的退出估算、实收与建议，以及 `web/browser/` 下的成本、建议与 CrossEx 替身。
- 作者自审后，两名隔离上下文的独立审查者分服务端、前端只读审查 `0667deaa..97880b5d`。另两名新审查者分别只读复核 `97880b5d..ab0c4ee4` 与 `ab0c4ee4..12ceaacf`，仅看当轮改动、直接调用方与对应测试。首审、薄盘与估值逻辑用高深度档，末轮复核限于成本表交互。首轮 1 项 P1 和 2 项 P2 在第一次复核时闭环，该次复核新增的 1 项 P2 在末轮闭环。无未结 P0、P1、P2。
- 按 codex-security 在本地核查签名、鉴权与交易边界。费用请求使用原签名客户端的固定 GET 路径，凭据来自当前绑定。登录态只投影所选双腿的角色费率、来源、绑定代次和采集时间。只读令牌沿用本地快照，MCP 不预热、不外查。独立冷却，费率接口超时或限频不会推迟核单和对冲。模拟值不进入预览、真实委托或条件退出。未用 Daybreak。
- 回滚到 `v0.422.0`，无数据或配置迁移。保留账本和凭据，先核清在途原单与残腿。没有改动交易执行、恢复、条件退出、历史与授权机制。

## 问题与处理

| 编号 | 已核实的触发与影响 | 修复和复核证据 |
| --- | --- | --- |
| P1-UI1 | 缺少账户费率和实收时，负费率草稿会被当作返佣，`-10000` bp 能把替身的 5 USD 抬高到 601 USD | `ab0c4ee4` 的 `entry-costs.ts` 为草稿单独执行表单范围与精度校验。估算测试覆盖负数、空白、越界、无效精度和官方返佣。 |
| P2-UI2 | 已选方式滑点超限，丢失了已确定的批量，其他两种同量方式无法比较 | `ab0c4ee4` 先核实归属，仅保留因行情受限的正数首批量，拒绝行不入榜。建议测试覆盖 Maker、FOK、RPI、归属不符和滑点，浏览器核对不切腿。 |
| P2-S1 | 文档未区分正常请求结束和在途撤销的冷却起点 | `ab0c4ee4` 更正文档，补测同一绑定下撤销、迟到回包、重复轮询、59,999 和 60,000 毫秒边界。 |
| P2-UI3 | 首轮增量复审发现，状态盘口与推送均超限时输入返佣的首个负号会使模拟表消失 | 修前 Playwright 复现输入框数量从 1 变 0。`12ceaacf` 的 `CostTable` 用原费率判断备选是否可比较。逐键输入 `-1.5` 后能清空，期间提示无效费率，预览仍禁用。 |

补充的薄盘展示与首轮修复同批复核。逐腿以余仓量封顶，按可见档位汇总原币成交额和覆盖均价。费用只取有效账户费率或同角色实收并按该腿汇率换算。两腿覆盖量相互独立，缺少深度不显示整仓净收益、Maker 情景或保本点，也不分摊本轮收益。

## Windows 原生验证

- 在独立工作树使用 `pnpm install --frozen-lockfile`，`pnpm check`、`pnpm build:web`、`git diff --check` 通过。定向检查按受影响范围复跑，未变路径复用已通过结果。按用例去重共 56 项定向测试和 17 项 Playwright 浏览器验收。
- 功能基线运行下列四组命令，分别通过 42、10、14、3 项。第一轮增量在第一组去掉未变的 `test/crossex-portfolio-income.test.ts` 后通过 39 项，第三组通过 14 项。末轮复跑第一组的 `crossex-insights` 和 `crossex-maker-advice` 共 21 项，第三组前 3 个文件共 5 项，均通过。两次增量都重新运行了类型检查、构建和差异检查。

```powershell
node --test test/crossex-fees.test.ts test/crossex-portfolio-income.test.ts web/test/crossex-insights.test.mjs web/test/crossex-maker-advice.test.mjs web/test/crossex-exit-estimate.test.mjs
node --test --test-name-pattern='^429 |巡检遵守同 key|仅 GET /api/crossex/state|CrossEx state |组合只读状态|条件退出净收益|资金费账单只签固定|凭据撤销|历史刷新鉴权失败' test/crossex-client.test.ts test/crossex-portfolio.test.ts test/crossex-execution.test.ts
node --test --test-concurrency=1 web/browser/crossex-cost.test.mjs web/browser/crossex-insights.test.mjs web/browser/crossex-maker-advice.test.mjs web/browser/crossex-sizing.test.mjs web/browser/crossex-maker.test.mjs
node --test --test-name-pattern='三栏工作台|条件退出只减预览' web/browser/crossex-portfolio.test.mjs
```

- 使用隔离临时目录、随机回环端口、打包页面与替身交易客户端。1280 和 390 宽度检查 CSP、页面异常、内联样式和横向溢出。浏览器保留登录路由实际返回的费率，注入已核实的持仓与本轮收支。整仓主动净额为 5.42 − 0.30 − 0.02 = 5.10 USD。薄盘两腿各覆盖 10/10 和 4/10，均价依次为 9.99、10.03 USDT，预计费用为 0、0.008024 USD。撤盘后估值消失。净额示例验证期间只有一次费率读取、一条盘口订阅、无写请求。
- 未运行真实账户或交易所请求，未启动真实服务、运行探针、使用 SSH、部署或使用 WSL。替身验收不覆盖真实账本到页面的端到端链路。未执行全量 Linux 测试、合入、推送或正式发布，交由主会话集成及 CI 验收。
