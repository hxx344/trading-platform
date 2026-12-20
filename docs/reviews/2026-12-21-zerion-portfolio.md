# 2026-12-21 EVM 钱包的 Zerion 429 恢复审查

R2 只读资产估值、调度和展示。功能区间 `5b51b4d9..31e05625`，回滚到已核实签名发布的 `v0.344.4`。无需配置或数据库迁移，旧版忽略新增的可选字段。服务器由用户升级。

## 范围

- 后端涉及 `src/asset/` 的 `sources/zerion.ts`、`sync.ts`、`evm-wallets.ts`、`ledger-read.ts`、`types.ts` 和 `daily-changes.ts`。只读请求沿用原鉴权、域名和响应限制。
- 资产页涉及 `web/src/asset/AssetConnections.tsx`、`asset-format.ts`，对应测试在 `web/browser/asset.test.mjs`、`test/asset-{evm-wallets,sources-zerion,daily-changes}.test.ts`。模块记录见 [资产账本](../asset.md)、[页面](../frontend.md) 和[待实测清单第 51 项](../live-results.md)。

## 自审与独立审查

两个地址各自保留最近失败，因此截图不能确定上游限额类型。旧逻辑遇到持续 429 仍可每 5 分钟连读两次。替身连续拒绝 6 轮时共 7 次请求，加长冷却期间未发请求。明细受限、标准接口成功时，两个地址一轮为 1 次明细和 2 次标准读取。成功后按链更新，过期窗口不因刷新而延长。

隔离只读首审 `5b51b4d9..834594b9` 按 D1–D7 沿调用路径核对四链净值、借款、Cap 奖励、日快照、请求预算和写回身份。P0 为 0，P1 与 P2 各 1 项。

| 问题 | 处理与证据 |
| --- | --- |
| P1-1 首次添加受限后标准汇总无效或被拒，旧偏好保留，可能持续 6 小时无法添加 | `31e05625` 在添加失败后也按当前密文核对并写回退出窗口的结果。新增测试先复现旧字段被合并保留，再验证下一次重试回到明细，以及迟到失败不影响替换后的 Key。 |
| P2-1 添加首次触发共享限流后没有立即回读，已打开的表单还可提交 | `31e05625` 返回 409 `rate_limited` 触发回读。表单保留输入并阻止提交，改名不受影响。HTTP 与两种宽度浏览器覆盖。 |

第二名隔离审查者只读复核 `834594b9..31e05625`，确认两项均已闭环，未发现新增 P0、P1、P2。核对了失败路径断言、HTTP 冲突回读和已打开的添加表单。

## 验证

- Windows 原生 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 通过。末次仅修正后端写回后复用网页构建并重跑类型、静态和浏览器检查。
- 首轮 `node --test test/asset-evm-wallets.test.ts test/asset-sources-zerion.test.ts test/asset-daily-changes.test.ts test/asset-sync.test.ts test/asset-values.test.ts test/asset-format.test.ts` 通过 114 项。修复后重跑钱包测试 27 项通过，复用未受影响的 89 项。另用模拟 fetch 验证 `liveSources` 选择的读取路径和四链净值。
- `node --test --test-name-pattern="EVM 钱包" web/browser/asset.test.mjs` 两项通过。1280 和 390 宽度均覆盖按链更新、共享冷却和添加首个地址失败，未见横向溢出、页面或 CSP 错误。
- 未访问真实账户或 Zerion。官方 [Portfolio 文档](https://developers.zerion.io/api-reference/wallets/get-wallet-portfolio)的示例数字无法互相核平，按本版规则会保留旧值。具体套餐响应头和实际地址汇总是否能核平仍待实测。全量测试和 Linux 验收由发布提交的主线 CI 执行。
