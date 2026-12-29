# CrossEx 字号、任务卡和风险提示审查

2026-12-29，R2 页面重排。范围为 `3a463b52..3bab63a0`。作者自审后，独立只读首审覆盖 `3a463b52..36743779`，另一位审查者只复核 `36743779..3bab63a0` 及直接相关函数、调用和测试。可回滚到 [v0.411.1](https://github.com/hxx344/trading-platform/releases/tag/v0.411.1)，已核实为正式版且九项附件已锁定，无需数据迁移。

## 改动范围

- `web/src/crossex/` 下的 CrossExPage、CrossExPortfolio、CrossExTaskOverview、CrossExProgressPanel、OpeningMargin、CrossExMarket、CrossExCustomPairPanel、CrossExAccount、CrossExAdlPools、CrossExRebalanceCard、CrossExAllTrades、CrossExHistoryPanel、CrossExInsights 组件及 `crossex-display.ts`。
- 同目录的 `crossex.css`、`crossex-task.css`、`crossex-portfolio.css` 和 `web/src/styles.css` 的 CrossEx 选择器。
- `web/test/crossex-form.test.mjs` 和 `web/browser/crossex-*.test.mjs` 中的 adl-ranks、balance、maker、maker-advice、orders、pairs、portfolio、venues 八个文件。

## 审查结论

- D1–D2 核对数量、币种、方向、实际挂单腿和配比。数量加千分位且保留小数精度。快照满 6 秒时解除合并并标记上次实仓。正常挂单须已回号且无成交迹象，另核对有效期、角色、持仓和冲突状态。
- D3–D4 核对过期、撤单、委托冲突、自动恢复、首腿已成交及人工核查。正常挂单保留敞口待核提醒，原始消息可在任务记录中查看。未更改接口、轮询、账户归属、交易参数、授权和确认动作。
- D5–D7 核对真实前端构建产物、替身路由、折叠控件、窄屏布局及回滚。主任务在独立工作树操作，未带入本地 main 的其他提交。
- 首审 P0、P1 均为 0。P2-1 指出预览收起说明后缺少 Maker 权限、拒单处理和旧 KORU 时限。`3bab63a0` 在 `CrossExPage.tsx:226–234` 按预览计划补齐，`crossex-maker.test.mjs:34–35,223,457` 覆盖通用 Maker 和旧 KORU 普通 Maker、RPI。独立增量复核确认闭环，韩国组合另核对分支。最终未留 P0、P1、P2。

## 验收

在 Windows 原生环境使用隔离数据。基线和增量的 `pnpm check`、`pnpm build:web`、`git diff --cached --check` 均通过。

1. `node --test "web/test/crossex-*.test.mjs"` 通过 101 项，包含长小数、进度截断、未决及恢复判定。预览文案修复复用该结果。
2. 使用 `TP_CROSSEX_SCREENSHOTS=1` 执行 `node --test --test-concurrency=2 --test-timeout=120000 "web/browser/crossex-*.test.mjs"`，53 项全部通过。检查桌面 1280 和手机 390 的任务与明细、预览、持仓、保护、历史、盘口和页面错误。调整空组合提示后一并更新空态断言。
3. PEPE 替身场景用 Binance 1000PEPE 多和 OKX PEPE 空，主腿成交 40%，配比 1:1000，挂单腿为 B。相同数据下，1280 宽任务卡约从 475 px 降至 307 px，390 宽约从 796 px 降至 550 px。另查看 1920 宽。账实差异和过期时恢复分列，核对原号及持仓期间没有发单。
4. P2-1 的两项旧 KORU 预览断言先在修复前复现失败。修复后运行 `node --test --test-concurrency=2 web/browser/crossex-maker.test.mjs web/browser/crossex-maker-advice.test.mjs web/browser/crossex-pairs.test.mjs web/browser/crossex-venues.test.mjs`，21 项通过，其余浏览器结果复用基线。

未连接真实账户或交易所，未部署服务器。全量测试、Linux 验收和签名发布由正式推送后的工作流执行。
