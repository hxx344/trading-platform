# 2026-12-11 Zerion 429 补读、地址间隔与当日额度区分 R2 审查（v0.260.1）

- **风险定级**：R2（资产账本 EVM 钱包对 Zerion 的读取间隔与 429 退避，不涉及资金、凭据与执行）
- **差异区间**：`af9886c0..5c913808`（首轮基线 `cb719698`，修复 `5c913808`）
- **起因**：Demo 套餐（300 次/天，当日仅用 8 次）下，两个地址一轮内间隔 400ms 连读，第二个地址被 429；429 一律退避 30 分钟，且按下次读取时间排序使同一地址每轮都排第二，长期读不到。
- **改动**：地址间隔 2 秒；429 按 `RateLimit-Org-Day-Remaining` 区分当日额度用完（`quota-exhausted`，退避到重置、至少 30 分钟）与短时过密（`rate-limited`，本轮等 2–30 秒补读一次，仍失败退避 5 分钟）；自动同步在 `rateLimitedUntil` 退避期内不再请求任何地址。
- **设计/实现文档**：[asset.md](../asset.md)「EVM 钱包地址资产扫描」《失败与并发》与实际做法回填
- **回滚版本**：`v0.260.0`，无数据迁移；旧版本把 `quota-exhausted` 文案当普通错误显示。

## 第一轮独立审查（`af9886c0..cb719698`）

由隔离只读审查子代理（`Research / flash`）按 D1–D7 审查：P0 / P1 为 0。

| 级别 | 位置 | 问题与处置 |
| --- | --- | --- |
| P2 | `src/asset/sync.ts` `evmSync` | 429 中止一轮后剩余到期地址仍会在下一分钟被请求；已在退避期内直接返回，与手动刷新同口径。 |
| P2 | `test/asset-evm-wallets.test.ts`、`test/asset-sources-zerion.test.ts` | 补齐长 Retry-After 不补读、预算不足不补读、旧数据 `quota-exhausted` 回退、`zerionDayResetMs` Unix 秒/非法/缺失头测试，并修正注释。 |
| P3 | `docs/asset.md:482` | 默认间隔改为 2 秒。 |

## 第二轮只读增量复审（`cb719698..5c913808`）

由新开独立只读复审子代理（`Research / flash`）核验：P0 = 0，P1 = 0，P2 = 0，P3 = 0，上一轮意见均已闭环，无需升级深审。

## 验证证据

- `pnpm check`（通过）；`pnpm build:web`（通过）
- `node --test test/asset-evm-wallets.test.ts test/asset-sources-zerion.test.ts test/asset-sync.test.ts`（全部通过）
- 分支 CI：`cb719698` 通过（run 48634971114），`5c913808` 见 run 48635831467
- 未运行：真实 Zerion 接口（未确认 Demo 套餐 429 是否带 `RateLimit-Org-Day-*` 头；缺失时按短时限流处理）
