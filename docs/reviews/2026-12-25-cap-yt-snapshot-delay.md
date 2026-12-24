# Cap YT 官方快照延迟时继续测算

2026-12-25 · R2 · 回退到签名正式版 v0.379.0，已核对发布状态和锁定的八件附件。没有配置或数据迁移。

## 范围与审查

按 [审查标准](../code-review.md) 自审，并在独立上下文只读审查 `1865784c..7ab199a7`。涉及 `src/cap-yt/{exit,feed}.ts`、`web/src/cap-yt/{cap-yt-sale.ts,CapYtExitPanel.tsx,CapYtSettlementPanel.tsx,CapYtSalePanel.tsx}`、`test/cap-yt.test.ts`、`web/test/cap-yt-exit.test.mjs`、`web/browser/cap-yt.test.mjs` 和 [模块文档](../cap-yt.md)。

- 本轮读取成功且各账户与全网核对通过时，允许使用官方返回的上一整点快照。按服务端校时计算延迟，在结果旁显示本地时间。现在卖出按已确认分配量计算，逐日测算与覆盖率保留原有外推。
- 采集失败、账户错期、报价或持仓过期时保留原有保护。延迟超过默认三分钟宽限的估值不替换覆盖率历史点，不写入退出采样或用于后续变幅参考。无新请求、权限、交易操作或持久化结构变化。

独立只读审查覆盖 D1–D7，在 Windows 原生环境补核 11 个内存场景。P0、P1、P2 均为 0。采纳一项 P3 文案建议，模块文档对覆盖率的说明改为从官方快照外推至当前，以涵盖跨小时延迟。

## 验证

- Windows 原生 Node 24.22.1，`pnpm check`、`pnpm lint:ts`、`pnpm build:web` 与 `git diff --check` 通过。
- `node --test test/cap-yt.test.ts web/test/cap-yt-exit.test.mjs web/test/cap-yt-form.test.mjs` 通过 55 项。覆盖整点、宽限边界、延迟 26 分钟、跨天、无效时间、来源失效、错期钱包、恢复采样及已确认奖励与外推的区别。
- `node --test web/browser/cap-yt.test.mjs` 通过 8 项。生产构建、替身后端与 Chrome，在 1280 和 390 宽核对三个面板、预计回款与锁定利润、逐日曲线、覆盖率历史、恢复后移除提示、CSP 和水平溢出。首轮发现刷新提示的类型遗漏以及截图时隐藏光标影响布局断言，恢复类型并沿用既有截图参数后复测通过。
- 仅使用隔离数据，未连接真实账户或部署服务器。全量测试与 Linux 检查交给正式发布提交的主线 CI。
