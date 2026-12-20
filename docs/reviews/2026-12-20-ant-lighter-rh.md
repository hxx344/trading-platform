# ANT 跨场所补齐 Lighter RH

2026-12-20，R2。功能差异 `c99e7ae8..d0227039`，增量修复 `d0227039..07d8bb30`、`07d8bb30..242f4cc7`。回滚使用已发布的 `v0.336.0`。无需数据库迁移，回退后旧版不会继续回补 RH 历史，已写入的隔离库数据仍保留。

## 范围

- [分析口径](../analytics.md) 与 `src/service/analytics/external-arb/{lighter-sync,rh-history,store,sync,types,attribution}.ts`、`src/service/analytics/export.ts`。
- `web/src/analytics/{ExternalArbPanel.tsx,external-arb-form.ts}`、`web/browser/analytics.test.mjs`、`test/analytics-external-arb.test.ts`、`test/analytics-rh.test.ts`。

## 核对结果

旧版本能读 RH 快照，归因只使用 Hyperliquid、Binance 逐笔记录。此次用资产 Lighter RH 连接与手动观察地址的并集，核对 L1 地址、子账户与合约，按成交和资金费的发生时间入账。新旧市场分开统计，现货及快照不混入。地址停用、删除与自动发现共用时核对有效范围。不新增凭据、不改变交易路径。

自审后由独立只读审查者对固定功能提交首审。P0 为 0，3 项 P1 和 1 项 P2 在 `07d8bb30` 处理。

- P1-1 资金费的合约标识可能矛盾。现在两种流水共同校验返回的市场编号、名称和类别。
- P1-2 历史终点早于窗口仍显示完整。现在同时核对账户与每条历史流的同步终点，覆盖不足明确提示。
- P1-3 同号异额静默去重。账本逐条核验，冲突时回滚该页并保留旧证据，流和总览标明缺口。
- P2-1 有资金费而成交读取失败时笔数显示零。现在明细和汇总保留未知，页面提示未核实。

独立增量复审核实以上四项均已闭环，另发现 P2-2，同号成交的价格或数量仅小数格式变化也会触发冲突。`242f4cc7` 在 RH 入账前统一小数文本，保留输入字符串的有效位。第二次独立增量复审核对等值重放与超出浮点精度的真实差异均符合预期。`v0.336.0` 的逐笔写入仅来自 Binance、Hyperliquid，没有旧版 RH 成交文本需要迁移。最终 P0、P1、P2 未决均为 0。

## 验证

Windows 原生执行 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 通过。`node --test test/analytics-rh.test.ts test/analytics-external-arb.test.ts test/analytics.test.ts web/test/external-arb-form.test.mjs` 32 项通过，包括资金费标识冲突、同页/跨页/跨同步同号冲突、旧窗口、错账户、仅资金费、限流、重叠去重、导出与停用删除。`node --test web/browser/analytics.test.mjs` 替身双视口 1280 和 390 均通过。最后一轮仅调整后端入账小数格式，重跑静态检查与 32 项测试，复用同一前端的构建和浏览器结果。三所合成数据净额为 282.70 美元，其中 RH 毛额 32 美元、资金费 -2 美元，快照 9999 美元未并入。已检查横向滚动、CSP 和页面截图。

获授权后用少量匿名 GET 核对 RH 公开样本，包括现货与永续分离、账户保留零仓旧市场、成交账户侧字段、费率档位和资金费时间单位。未读取用户账户或凭据，未发单或部署。真实钱包的全量历史覆盖率仍取决于交易所响应和分页预算。Linux 和全量检查由主线 CI 执行。
