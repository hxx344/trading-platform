# 原生 ADL 重启恢复与 CrossEx 一键平衡临发重验审查

2026-12-27，R3。审查范围 `4fe1c728..95590647`。关联 [#292](https://github.com/hxx344/trading-platform/issues/292)、[#293](https://github.com/hxx344/trading-platform/issues/293)、[#295](https://github.com/hxx344/trading-platform/issues/295)。回滚到 [v0.391.0](https://github.com/hxx344/trading-platform/releases/tag/v0.391.0)。无数据库结构变更。回滚前须确认没有状态为 `awaiting_reconcile` 的 ADL 事件，旧版本不会正确续核。

## 涉及路径与风险

- `src/native-spread/adl-guard.ts`。发单前落盘、重启先核原单、逐笔核对、每轮 20 条轮转、旧库补核。风险是重复减仓、多减留下裸空，或未决事件被遗忘。
- `src/crossex/service.ts`。手动一键平衡的发送守卫。风险是用过期盘口发单，或把已发送误记为未发。
- 覆盖 `test/native-adl-recovery.test.ts`、`test/crossex-execution.test.ts`。做法见[原生价差](../native-spread.md)与 [CrossEx](../crossex.md)。

## 审查结论

- ADL 首审 `1b2c935d`，P0 0、P1 1、P2 1、P3 3。P1 是现场缩小后的减仓量在成交后被原目标还原，持仓快照滞后时会多减。P2 是最新一笔查到上限就转人工，较早原单从未核对。
- `d0d703cc` 关闭以上五项。目标同步收紧并落盘，全部原单逐笔核完再转人工。停机期间新增的敞口不自动补减，已写入文档。
- ADL 增量复审 `d0d703cc`，P0、P1、P2 均为零，新增 P3 1 项：旧库补核写库失败后本进程不再重试。已在 `95590647` 修复并补用例，该笔为作者自审。
- CrossEx 首审 `37bba89c`，P0、P1、P2 均为零，P3 1 项：更新说明写「提示重新预览」，页面实际显示「CrossEx 发送前检查未通过，请求未发出。」旧预览会清除，用户须重新预览。模块文档的表述准确，说明用词在此更正。审查确认守卫到发出请求之间没有等待，其他发单路径没有同类缺口。

## 验收

- Windows 原生 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`，以及 `test/native-*.test.ts`、`test/crossex-*.test.ts`。
- 新增 ADL 用例首批 10 项中 9 项在 v0.391.0 上失败，后续 3 项在 `1b2c935d` 上失败。CrossEx 新增 2 项在 v0.391.0 上失败。
- 未连接真实账户或交易所，未升级服务器。Linux 全量测试与签名由发布工作流执行。
