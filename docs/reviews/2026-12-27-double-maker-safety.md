# 双边被动挂单临发重验、失配撤单与查无归档审查

2026-12-27，R3。关联 [#294](https://github.com/hxx344/trading-platform/issues/294)、[#296](https://github.com/hxx344/trading-platform/issues/296)。回滚到 [v0.392.1](https://github.com/hxx344/trading-platform/releases/tag/v0.392.1)。无数据库结构变更，状态记录只新增可选字段。回滚前须核清双边挂单的全部待核委托，旧版本会在 11 分钟后按一整步容差归档。DEX 实盘总开关当前关闭，本次不改变开关。

## 涉及路径与风险

- `src/varlighter/double-maker.ts`、`src/varlighter/double-maker-evidence.ts`、`src/varlighter/engine.ts`、`src/varlighter/orders.ts`。风险是按过期盘口开仓、只剩一条腿在簿、把仍可能成交的委托当作未成交归档，以及重复对冲。
- 覆盖 `test/varlighter-double-maker-safety.test.ts`、`test/varlighter-lighter-shards-double-maker.test.ts`。做法见 [docs/dexspread.md 第 97 节](../dexspread.md)。

## 审查结论

- 首审 P0 0、P1 1、P2 3、P3 4。P1 是另一腿未核清时首腿残留在簿，转人工后停止查单。P2 是缺少告警通道、Hyperliquid 查无但已有成交时不能入账、停用后在途委托不再推进。均已修复。
- 第二轮独立增量复审，P0、P1 为零，P2 2、P3 3。P2 是第二腿持续挂不上时首腿反复挂撤，以及平仓腿在对侧未核清时不撤。两项 P2 和两项 P3 已修复，Lighter 过期归档不核对本单成交登记为已知限制。
- 第三轮独立增量复核，P0、P1、P2 均为零，新增 P3 3 项，都只影响告警：撤单告警误报、不同委托的身份冲突共用去重编号、告警文案没有提到盘口过期。均已修复并补用例，这一笔为作者自审。
- 三轮审查者都没有运行测试，结论来自读代码。测试由作者运行。

## 遗留

- Lighter 查无且实仓不符时只提醒，没有人工结单入口。其他策略占用同场所同标的时该配对暂停推进并告警。已并入结算底数的历史归档没有原号，无法自动复查。
- 单腿预测挂单 `src/varlighter/maker-engine.ts` 可能同样缺少发送前的盘口期限检查，本批未处理，开启该策略实盘前须另行核实。

## 验收

- Windows 原生 `pnpm check`、`pnpm lint:ts`，以及 `test/varlighter*`、`test/dex-*`、`test/security-audit*`。
- 未连接真实账户或交易所，未升级服务器。Linux 全量测试与签名由发布工作流执行。
