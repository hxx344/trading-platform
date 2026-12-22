# 2026-12-23 EVM 钱包 Zerion 格式误判与限流乒乓死循环修复审查

R2 只读资产解析、标准汇总口径核对与限流退避调度。审查基线 `e77e1a26..f75863a2`、增量修复 `f75863a2..6b01ab44`（均无冲突变基至主线 `007e7f66` 后对应 `7579c037`、`892d0c41`），回滚至已核实签名发布的 `v0.358.1`。不改动数据库结构、配置格式、前端视图字段或安装脚本，旧版可直接读取现有状态无损回退。服务器由用户自行升级。

## 范围

- 后端：`src/asset/sources/zerion.ts`、`src/asset/evm-wallets.ts`、`src/asset/sync.ts`。只读请求沿用原 Basic 鉴权、固定域名、超时与响应上限。
- 测试与文档：`test/asset-sources-zerion.test.ts`、`test/asset-evm-wallets.test.ts`、`docs/asset.md`。前端页面源码未改动。

## 自审、独立审查与增量复审

生产故障链路核对：

1. 单页 `/positions/` 无条件执行跨页 `(type, id)` 深度相等校验，且 `links.next` 校验未归一化 EIP-55 大小写地址与末尾斜杠；单页隐藏/非四链碰撞或多腿 DeFi 仓位会持续触发 `ZerionError('invalid')`。
2. `evmRetryMs` 将 `invalid` 落入 5 分钟默认分支，高频重打占 25% 月子额度的高级明细接口导致触发 HTTP 429。
3. 标准 `/portfolio` 对账硬编码 5 个类型桶精确等于 `total.positions`（误差 `< 0.005`），未兼容 Zerion 未归桶的 `reward`/`investment` DeFi 仓位与多链 2 位小数舍入，且 `updatedAt` 取响应后时间（L049）；同时 HTTP `202` 被当作成功响应处理。
4. `readEvmValue` 在单个地址标准汇总失败时当场删除共享 `portfolioUntil`，导致同批其余健康地址立即打回限流的明细接口并再次推高 60 分钟退避与重设窗口，形成 60 分钟乒乓死循环。

第一名隔离只读审查者按 D1–D7 核查 `v0.358.0..f75863a2`：P0 为 0，P1 为 0，P2 共 2 项，P3 共 3 项，总体结论通过。

| 问题 | 处理与证据 |
| --- | --- |
| P2-1 `isEvmPortfolioFailure` 用前缀匹配把 8 种明细专属 `invalid` 原因也算作标准汇总失败，可能提前清除共享降级窗口 | `892d0c41`（原 `6b01ab44`）抽出 `zerionInvalidMessage`，在 `evm-wallets.ts` 改为精确白名单 `PORTFOLIO_FAILURE_MESSAGES`（仅含 `rejected`、裸 `invalid` 与 5 种标准汇总可达原因），补纯函数与多地址回归测试。 |
| P2-2 多页去重合并 `pagePositions -> priorPagePositions` 存在不可达 `else` 死分支 | `892d0c41`（原 `6b01ab44`）简化为直接 `priorPagePositions.set(posKey, items)` 并注明跨页键已在前置循环处理。 |
| P3-1/2/3 灰尘借款接近 `tol` 叠舍入误差的极窄边界、`docs/asset.md` 两处 `503` 文案及边界用例 | `892d0c41`（原 `6b01ab44`）将毛额防线门槛改为 `borrowed > 2 * tol`，文档补齐 `202/503` 与 `2 * tol` 口径，单测补测 `http://` 降级、`..` 路径穿越、负值 `borrowed` 与缺 `wallet`。 |

第二名隔离只读审查者（轻量档）增量复审 `f75863a2..6b01ab44` 及其直接调用方 `src/asset/sync.ts`，确认全部 P2/P3 闭环，无新增 P0/P1/P2/P3，无需升级深审。

## 验证

- 变基前全套本地检查：`pnpm check`、`pnpm lint:ts`（0 违规）、8 组资产与 Zerion 测试（`asset-sources-zerion`、`asset-evm-wallets`、`audit-market-quant-fixes`、`asset-daily-changes`、`asset-sync`、`asset-values`、`asset-store`、`asset-format`）全部通过。
- 变基至 `v0.358.1`（`007e7f66`）后复跑 Windows 原生 `pnpm check`、`pnpm lint:ts` 及 `asset-sources-zerion`、`asset-evm-wallets`、`audit-market-quant-fixes` 全部通过。
- 未运行：真实 Zerion API 实测（不访问真实凭据或线上接口）、服务器部署（由用户自行升级）；前端源码未变，未重跑浏览器验收；Linux 全量测试与签名发布由本版本主线 CI 和发布工作流把关。
