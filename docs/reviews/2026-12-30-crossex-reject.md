# CrossEx 拒单展示与暂停自动重试

2026-12-30，R3。面向已受理委托的终态回报。回滚可用 [v0.417.1](https://github.com/hxx344/trading-platform/releases/tag/v0.417.1)，需先暂停、核清原号和两腿实仓，并保留账本。旧版缺少连续拒单保护。

## 范围与证据

- 合入功能范围 `b5cce955..5d57513d`，分为 `3bb354e7`、`4842039e`、`5d57513d` 三个提交。文档与版本提交另计。
- 后端改动位于 `src/crossex/` 下的 `client.ts`、`types.ts`、`rejection-reason.ts`、`evidence.ts`、`entry-rejects.ts`、`generic-exec.ts`、`execution.ts`、`rpi.ts`、`auto-resume.ts` 和 `service.ts`。页面涉及 `web/src/crossex/` 的 `CrossExProgressPanel.tsx`、`CrossExOrderRows.tsx` 和 `crossex.css`。同步模块文档、索引及下述定向测试和 `web/browser/crossex-fixture.mjs`。
- 只读规划后由作者自审。两路独立审查分别覆盖首腿结算与恢复、回报解析与展示。新审查者分两轮增量复核。初审区间 `53d27a8f..3434f1f8`，二审 `3434f1f8..3f96e443`，三审 `36e6f883..b6c944cd`。与主线对齐后用 `git range-diff` 核对，功能补丁一致，冲突只涉及模块文档插入位置。新主线的任务通知只读状态与进度，不转发回报文本。
- 按 Codex Security 的固定差异审查方法在本地复核交易执行和敏感信息边界。扫描工具未能识别工作树，没有生成扫描报告。三轮固定差异的 `git diff --binary --full-index` SHA-256 依次为 `19fc49b004b9f1449601894d2430f633973d21a27d751bff9346f00b4b6774c1`、`806b5eae7279cd14fbeb7dc06abaa094ff0b4ad78a759e51985ee0f44241e0f1`、`aa9730f9d7073e757bef51cdaa46ed01054195204072ced8e3ae0c044cccc056`。

## 发现与处理

| 级别 | 触发与影响 | 已验证的处理 |
| --- | --- | --- |
| P0 | 自由文本中的短数字或前置数字可能回显账户标识和验证码 | 先检查整段敏感内容。只提取受限错误码、交易词和具有明确交易含义的数值，整份序列化回报断言不含测试凭据和标识 |
| P1 | 第三笔迟到，旧双 FOK 和 Maker 在撤销续跑时可能遗漏核仓收尾 | 仅核清原号并核仓，校验账户锁和任务，成功暂停，异常留待核。核仓不给发单授权 |
| P1 | 拒因仅在私有推送里出现，原号查单缺失 | 按账户绑定、任务、原号、受理号、终态及时间匹配后只补脱敏展示。冲突、错号或时间不符时不补 |
| P2 | 裸数字错误码格式不一、旧推送可覆盖拒因 | 统一受限数字码，忽略迟到旧帧，同一时刻冲突后重放仍禁止补充 |
| P2 | 禁用自动续跑后手动继续沿用旧计数，迟到核仓失败误报重启 | 用户确认后清零且不增加授权，失败保留连续拒单与待核信息，重启前检查暂停结果 |

复审未留待处理的 P0、P1 或 P2。拒因详情字段只作展示。保留原号终态、明确触价和 FOK 判定，仅同一进度连续三笔未归类的首腿零成交 `REJECT` 触发暂停。自动核对或重启不重置。IOC 对冲、残腿和 ADL 继续走原保护，不从拒因文案推导成交或重试许可。

## 验收

- Windows 原生 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 通过。14 项定向替身测试包含 MAGMA、迟到拒单、原号待核、仓位异常、重启、人工继续、敏感信息和乱序推送。
- `node --test --test-concurrency=3 test/crossex-client.test.ts test/crossex-portfolio-adl.test.ts test/crossex-rpi.test.ts test/crossex-auto-resume.test.ts test/crossex-execution.test.ts test/crossex-generic-recovery-speed.test.ts test/crossex-refusal-contract.test.ts test/read-token.test.ts test/crossex-task-alerts.test.ts`，488 项通过。对齐 `v0.417.1` 后应用源码和这九套用例未变，复用结果。补跑 `node --test --test-concurrency=2 test/loss-breaker-gate-crossex.test.ts web/test/audit-web-core-trade-fixes.test.ts web/test/crossex-form.test.mjs`，83 项通过。
- `node --test --test-concurrency=2 web/browser/crossex-venues.test.mjs web/browser/crossex-pairs.test.mjs web/browser/crossex-history.test.mjs`，21 项通过。1280 和 390 宽度查看任务卡和委托详情，确认第三笔后没有第四笔。
- 使用替身回报，不核验实盘账户，不发真实委托，不部署。历史未记录的拒因无法还原，示例码不代表截图订单的实际原因。Linux 全量与签名验收由主线工作流执行。
