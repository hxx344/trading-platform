# EVM 钱包手动更新审查记录

- 日期：2026-12-10
- 范围：资产账本 EVM 钱包（Zerion）手动更新接口、防连点与 429 冷却保护、连接页整组「立即更新」与单地址「更新」按钮、单测、浏览器验收与文档
- 等级：R3（新增受登录与 `x-pa-executor` 保护的写接口、解密 Zerion Key 与地址发外部请求、同步锁下写账本与当日快照）
- 审查方式：作者自审；独立只读 R3 首轮高深度审查；修复后独立只读二轮增量复审
- 回滚版本：`v0.253.0`。不改 SQLite 表结构、`config.json` 与 `install.sh`；旧版本自动忽略新增的 `settings['evm-wallets-cooldown']`，其余数据与页面功能照常运行

## 结论

P0、P1、P2、P3 均已清零，达到 R3 合并门槛。二轮增量复审确认首轮全部 4 项问题均已闭环，未引入新缺陷。

## 首轮问题与处理

| 级别 | 问题 | 处理与证据 |
| --- | --- | --- |
| P1 | `evmRateLimitRemainingMs` 无条件回扫 `state.wallets` 中残留的 429 错误，导致已通过新增成功/自动同步成功/换 Key 解除的 429 退避被旧错误复活，且换 Key 后遇 401 会误报 429 | `src/asset/evm-wallets.ts` 增加 `fallbackToWallets = false` 开关，`src/asset/sync.ts` 通过 `evmCooldownEntry` 仅在数据库尚无 `settings['evm-wallets-cooldown']`（老版本升级兜底）时回扫钱包错误，一旦持久化即以 `rateLimitedUntil` 为唯一事实来源；新增跨路径 429 回归测试覆盖。二轮复审确认闭环 |
| P2 | 全部手动刷新遇到 40 秒总预算部分截断时，页面仍弹出「已完成 EVM 钱包更新」 | `web/src/AssetConnections.tsx` 发起前记录预期刷新的地址及其 `lastSync`，返回 200 且无错误时检测到部分地址未刷新改提示「已更新部分地址，其余地址将在下一轮继续」；同时恢复纯 `import type` 避免前端分块带入服务端模块。二轮复审确认闭环 |
| P2 | R3 失败路径与权限矩阵测试缺口 | `test/asset-evm-wallets.test.ts` 补齐首地址 40 秒预算超时 vs 单请求网络超时、未登录 401 与只读令牌 403 `read_only`、读取期间重新导入 `reimported`、429 跨路径与老数据兼容、密文损坏/缺行；`web/browser/asset.test.mjs` 补齐 200 钱包错误不弹 `.saved-notice`。二轮复审确认闭环 |
| P3 | `refresh()` 未做 `writer.busy` 入口保护，且单地址提示未判目标钱包仍存在 | `web/src/AssetConnections.tsx` 入口增加 `if (writer.busy) return;`，单地址 `saved` 改查 `targetWallet && !targetWallet.error`。二轮复审确认闭环 |

## 安全边界核查

- `POST /api/asset/evm-wallets/refresh` 挂载于 `src/asset/http.ts` `writes` 映射，自动经 `src/http.ts` 登录态、`x-pa-executor`、JSON 与只读令牌 403 `read_only` 校验；`parseEvmWalletRefresh` 严格校验 `{}` 或 `{id: UUID}`。
- API Key 与完整钱包地址仅以密文存放于 `connections`，所有响应、报错、`settings['evm-wallets-cooldown']`、快照与 DOM 均不包含秘密材料。
- `lease.write` 事务内复核 Key 密文、单地址存在性与密文一致以及 `import-info`，读取期间换 Key、删 Key、删地址、密文替换或重新导入账本均拒绝/丢弃陈旧写入，不产生孤儿汇总行。

## 已运行

- `pnpm check`：通过。
- `pnpm build:web`：通过。
- `node --test --test-reporter=dot test/asset-evm-wallets.test.ts test/asset-store.test.ts test/asset-sync.test.ts test/asset-http.test.ts test/executor-modules.test.ts`：全部通过。
- `node --test --test-reporter=dot web/browser/asset.test.mjs`：8/8 通过（含桌面 1280×800 与窄屏 390×844 完整手动更新、10 秒防连点、失败不弹绿条、删除 Key 禁用按钮、无横向溢出、无 CSP/页面异常与秘密不回显）。
- `git diff --check`：通过。

## 未运行与待实测

- 未访问真实 `api.zerion.io`：真实 Zerion 账户下的手动刷新耗时与限频头表现由用户在配置真实 API Key 后验证。
- 本机为 Windows，未运行完整 `pnpm test`（依赖 Linux 完整 CI 覆盖）。
