# CrossEx 分批恢复、PEPE 市价、快速成交参考及只读复查

2026-12-30 · R3。基线 `6574ebdd`（v0.427.1），功能 `8ef1aa3f`，修订 `6968bc5f`、`10555f5d`。执行和只读投影、页面分别独立只读审查固定差异及直接调用。第二轮复核冷却落盘、计次、投影和建议，第三轮仅核查计次通知增量。范围见 [CrossEx](../crossex.md) 和 [只读 MCP](../mcp.md)。

- 执行涉及 `src/crossex/{auto-resume,evidence,generic-exec,open-retry,pair,types}.ts` 及 `test/crossex-{client,generic-market-hedge,multi-pair}.test.ts`。按单号查询、按本批缺口补差、按同一进度累计回退。只允许丢弃一次同号、字段一致且时间轻微落后的零成活单，不能据此结清。无法追溯旧任务笼统报错的具体冲突字段。新报错区分身份、数量、回执时间与终态等原因。
- 保留发单前记账、读写隔离、同 UID 锁、额度和数量限制。PEPE 按合约和数量配比校验，市价须显式选择，有可能滑价。自动补差均为保护限价 IOC，普通 Maker 和 RPI 成交后按最新盘滑点保护，双 FOK 保留锚价。人工暂停不授予续跑。
- 只读涉及 `src/read-{projections,redact}.ts`、`tools/mcp/readonly.ts`、`test/{read-token,mcp-readonly}.test.ts`。沿用 portfolio 权限和本地账本，最多返回 20 项近期复查，原因、结果及结构化编号脱敏。未增交易所访问或写权限。
- 前端涉及 `web/src/crossex/` 的 CrossExPage、CrossExMakerAdvice、crossex-form、entry-costs 及样式，`web/{test/crossex-maker-advice,browser/crossex-pairs}.test.mjs`。按首批可用数量和盘口末档试算，PEPE 统一到每枚价格。仅改草稿，不承诺成交，不扣手续费。

## 发现与处置

| 等级与编号 | 修复与失败路径验证 |
| --- | --- |
| P0 CX-COOL | 只减原单迟到核清或终态落盘后核仓中断，原路径可能提前续跑。只减成交时间和次数同时入账，实仓配平后等待剩余冷却。测试先见迟到原单核清即运行，修复后按三轮 15、30、45 秒等待，第三轮转人工，期间不重复发单。 |
| P1 CX-REF | 调仓消息和通知透出数字订单号。复现原文泄露后补齐诊断脱敏，测试核对消息、通知、复查记录与结构化字段的别名一致性。 |
| P2 CX-RESTART | 明确重启立即核一次原号，测试经过 markRestart，计数 8 到 9 后按 30 秒退避。 |
| P2 CX-PROGRESS | A 腿成交推进进度时同步补差计次基准。测试首查后间隔 3.1 秒，第三次补齐失败后才转只减。 |
| P2 CX-COUNT | 旧任务没有两项复查次数时省略字段，测试同时验证新增计数原值。 |
| P2 CX-PAIR | 跨标的组合也曾给出可填数值。与价差图共用品种身份检查，覆盖不同标的、过期、深度和额度不足。 |
| P2 CX-NOTICE | 二审发现 A 腿推进后仍显示 13/40 并提前通知。改用核清后的账本计数，回归验证 1/40 且没有发送提醒。 |

七项均已复核关闭，未发现新增阻断项。

## 验证和回退

- Windows 原生 `pnpm check`、`pnpm build:web`、`pnpm quality:test --risk R3` 通过。首轮另验恢复速度、自动恢复及表单共 100 项。`pnpm quality:plan --risk R3 --browser` 构建并通过 15 个浏览器用例，含 1280 和 390 宽度下显式选择 PEPE 市价、风险说明和填入草稿。
- 第二轮重跑上述浏览器集与检查，恢复、多组合、组合风险、MCP、令牌和价差建议 7 个文件共 231 项通过。通知修订后重跑 `pnpm check` 和自动恢复、退避、通知相关 9 项，未变的界面与只读检查复用。固定差异通过 `git diff --check`。
- 均为替身或隔离账本。未通过真实账户试单，未部署。Linux 全量、安装和巡检由候选及主线 CI 验收，签名与附件由正式发布核对。
- 回滚目标 v0.427.1。暂停新批次，核清原号及实仓，停止 PEPE 市价计划后保留账本和配置回退。旧版本不支持继续该市价计划。

~~~quality
{"reviewed":"10555f5d6966d83df7ebf00689c42733609b3bf3","findings":[
  {"id":"CX-COOL","severity":"P0","cause":"crossex-reopen-cooldown","file":"test/crossex-multi-pair.test.ts","title":"PEPE B 腿原号恢复不继承上一批退避和减仓决策，三轮回退有界，迟到只减与核仓重启保留冷却"},
  {"id":"CX-REF","severity":"P1","cause":"diagnostic-order-redaction","file":"test/read-token.test.ts","title":"R2: CrossEx cx-* 脱敏、/api/crossex/state?pair 与 /api/crossex/local-history 白名单及 L215 一致别名"}
]}
~~~
