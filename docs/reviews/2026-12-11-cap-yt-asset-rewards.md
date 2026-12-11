# 2026-12-11 Cap YT 累计 `$CAP` 计入资产 EVM 钱包 R2 审查（v0.266.0）

- **风险定级**：R2（跨模块只读数据计入资产估值，出错会静默影响资产总额；不涉及资金、凭据、库结构与部署）
- **差异区间**：`d785ad17..9131ced2`（首轮基线 `98c64310`，修复 `9131ced2`）
- **改动**：资产「EVM 钱包」汇总行为每个地址加入 Cap Pendle YT 已累计 `$CAP`（Cap YT 内存快照外推值 × CAP 现价），资产每次同步更新；Cap 官方接口失败时不再外推，奖励超过 45 分钟未更新时汇总行标「部分地址未更新 · 保留旧值」。
- **设计/实现文档**：[asset.md](../asset.md)《Cap YT 累计 `$CAP` 计入 EVM 钱包》，[cap-yt.md](../cap-yt.md)《局部降级》后一条
- **回滚版本**：`v0.265.2`，无数据迁移；旧版忽略 `evm-wallets` 设置里的 `capReward` 字段。

## 第一轮独立审查（`d785ad17..98c64310`）

由隔离只读审查子代理（`Research / flash`）按 D1–D7 审查：P0 = 0，P1 = 2，P3 = 3。

| 级别 | 位置 | 问题与处置 |
| --- | --- | --- |
| P1 | `src/service/cap-yt.ts` `capRewards` | Cap API 曾成功后持续失败，冻结持仓仍被无限外推写入资产；已改为最近一次 Cap 读取失败时返回 null，时间戳取 `snapshot.generatedAt`。 |
| P1 | `src/asset/evm-wallets.ts` `aggregateEvmWallets` | 奖励长期未更新时汇总行仍显示正常同步；已按 45 分钟判过期并降级状态、报错；数量价格不变时每 5 分钟重打时间戳，避免误判。 |
| P3 | `src/asset/evm-wallets.ts` `nextEvmCapReward` | 舍入为 0 仍新增空行；已先舍入再判断。 |
| P3 | `src/service/cap-yt.ts` | `at` 未对齐快照时刻；随 P1 一并修复。 |
| P3 | `web/src/AssetConnections.tsx` | EVM 钱包卡片的地址估值不含 `$CAP`，与汇总行不一致；登记于 asset.md，暂不改。 |

## 第二轮只读增量复审（`98c64310..9131ced2`）

由新开独立只读复审子代理（`Research / flash`）核验：P0 = 0，P1 = 0，P2 = 0，P3 = 0，上一轮意见均已闭环，无需升级深审。

## 验证证据

- `pnpm check`（通过）
- `node --test test/asset-evm-wallets.test.ts test/cap-yt.test.ts test/asset-format.test.ts test/asset-values.test.ts test/asset-daily-changes.test.ts`（全部通过）
- 未通过（与本次无关）：`test/asset-source-import.test.ts` 在本机 Windows 上改动前后同样 6 项失败（导入备份路径），以 Linux CI 为准
- 未运行：浏览器验收（页面仅改一句说明文案）；真实 Cap 接口
