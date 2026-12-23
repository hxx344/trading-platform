# Cap YT 退出评估与套保覆盖率曲线

2026-12-24 · R2 · 回滚 v0.370.0（已核对正式版及 8 件附件）。旧版忽略独立监控库新增的 `cap_yt_exit_samples`，无需迁移。

## 范围与审查

- 功能基线 `402819d9..d9da96ac`，增量 `d9da96ac..4fa8ab21`。涉及 `src/cap-yt/{exit,feed,model,store}.ts`，`web/src/cap-yt/{CapYtPage.tsx,CapYtExitPanel.tsx,cap-yt-form.ts,cap-yt-exit-plot.ts,cap-yt.css}`，模块文档与索引、Cap YT 服务端单测、新增退出计算单测和替身浏览器测试。
- 作者自审及独立只读首审覆盖净衰减计算、实际空单与外推奖励匹配、采样时效与隔离、只读投影、页面退化和验证路径。仅估算下一天或到期前剩余时段的差额。未套保的新增按零估值，补空比例与成本由用户设定，历史点不假造过去的成交。未改交易、资产核算、权限、依赖、安装与部署。
- 首审 P0 为 0，P1 两项，P2 一项。修复结果见下表。
- 对 `d9da96ac..4fa8ab21` 使用全新隔离上下文独立只读复审，三项均已闭环。P0、P1、P2 遗留各 0 项。

| 编号 | 触发与影响 | 修复及证据 |
| --- | --- | --- |
| P1-1 | 同组钱包间转移会令逐户取小的资格合计下降，误报覆盖不足 | 对整组合格量和链上量取小。`test/cap-yt.test.ts` 对照转出 0%、25%、100% 的退出测算 |
| P1-2 | 官方累计释放缺失时，时间估算的剩余池仍可产生 K | 拦截缺失或非法的累计释放量，当前与入库同路径。`exitAfterTransfer(0, null)` 验证 |
| P2-1 | 格式错误的退出历史字段可能导致绘图失败 | `parseCapYtHistory` 拒绝非数组，兼容旧版省略字段。`web/test/cap-yt-exit.test.mjs` 覆盖对象、字符串和空值 |

## 验证

- Windows 原生 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --check` 通过。修复后重新执行。
- `node --test test/cap-yt.test.ts test/cap-yt-dump.test.ts web/test/cap-yt-exit.test.mjs web/test/cap-yt-form.test.mjs web/test/cap-yt-hedge-plan.test.mjs`，75 项全部通过。包括新增奖励匹配、费用与持平价、临到期与非正净衰减、时效、缺桶和只读令牌隔离。
- `node --test web/browser/cap-yt.test.mjs`，6 项通过。替身后端、生产构建，1280 和 390 两种宽度核对截图、严格 CSP 和无横向溢出。验证按需订阅、历史穿越、键盘提示、参数变化、行情失效和旧空单撤下与恢复。
- 未连接真实钱包或交易账户、未下单、未部署。全量和 Linux 验收由同一正式版提交的主线 CI 把关。
