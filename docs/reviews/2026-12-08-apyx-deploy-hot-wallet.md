# Apyx 一键部署极简化、自动生成热钱包与自动绑定 独立 R3 审查记录

2026-12-08，**R3 高风险**（冷钱包签名的合约创建交易、浏览器内存 CSPRNG 自动生成 Operator 热钱包、冷热分权与跨模块互斥、部署后自动重试绑定与 401 会话失效恢复）。方案与边界见 [docs/apyx.md](../apyx.md) §14.6。

- **提交范围**：`6253e5a0..cd6ae777`（`8d9eb826` 功能基线，`1b65a770` 首轮修复，`cd6ae777` 二轮修复）
- **回滚版本**：`v0.219.6`（纯前端改动，无后端接口、SQLite 或钱包磁盘格式变更）

## 首轮独立 R3 审查（`6253e5a0..8d9eb826`）

结论：P0=0、P1=2、P2=5、P3=3。

已确认无问题的部分：

- 公开仓不含任何金库合约字节码，编译产物仍在浏览器内存解析。
- 自动生成的 Operator 私钥仅驻留浏览器内存（`crypto.getRandomValues`），不写入 `localStorage`、`sessionStorage`、`PendingVaultDeploy` 与 `profile.json`，且面板保持零 `api`/`fetch` 与零内联 `style=`。
- 冷钱包独立签名部署交易、`onBeforeSend` 意图记录、防重复部署锁、跨模块 Operator 避让（L207/L213/L222）与 `probeVaultDeploy` 核验链路均保持完好。

发现与处理：

| 级别 | 问题 | 处理 |
| --- | --- | --- |
| P1 | `runAutoBind` 收到 HTTP `401` 时停留在 `'binding'` 态，且 `api.ts` 同步派发 `READ_SESSION_EXPIRED` 清空服务端状态并卸载 `ApyxWalletTab`/`ApyxFlashLoopTab`，直接销毁未备份内存私钥。 | 已修：在 `apyx-vault-deploy.ts` 定义纯类型/常量 `DeploySessionMemory` 与 `EMPTY_DEPLOY_SESSION`；在 `ApyxPage.tsx` 托管纯浏览器内存部署会话（零服务端数据），401/offline 卸载子面板时懒加载渲染 `ApyxDeployMemoryBackup` 提供「备份私钥」「下载 `profile.json`」与「重新连接并继续绑定」；`runAutoBind` 收到 401 时先更新托管会话为可重试 `failed` 态再回调 `onExpired()`。 |
| P1 | `ApyxFlashLoopTab.tsx` 在 `<ApyxLoopVaultPanel>` 上挂 `key={JSON.stringify(binding)}`，跨标签页 `storage` 事件触发整树卸载销毁内存热私钥。 | 已修：将 `key={JSON.stringify(binding)}` 下移至 `ApyxLoopVaultPanel.tsx` 内的 `<FlashLoopOwnerConsole>`。 |
| P2 | `isTransientBindRpcError` 对裸 `502`（`code === ''`）盲目重试，存在代理断连但后端已落盘时重复写库风险（L039/L092）。 | 已修：仅对后端明确未落盘错误码 `vault_code_missing` / `rpc_unavailable` / `rpc_incomplete` 重试。 |
| P2 | CoW `ApyxWalletTab` 绑定成功后未调用 `onCommit`，刷新返回前可能出现短暂态 A 闪烁。 | 已修：`ApyxPage` 透传 `onCommit={execLive.commit}`，绑定成功后立即提交状态。 |
| P2 | `autoBind.status === 'missing-key'` 未锁定再部署；可选自定义 `rpcUrl`/`wsRpcUrl` 未在部署前预检；本地参数校验失败误设 `canRetry: false`。 | 已修：`hasUnboundDeploy` 覆盖所有非 `'idle'` 态锁定 `canDeploy`/`handleDeploy`；`buildPlan()` 预检可选自定义 RPC；本地校验失败改为 `canRetry: true`。 |
| P2 | 已配置时 `ApyxWalletTab` 仍生成未使用随机私钥；撞址重生成 `useEffect` 缺 `busy !== null` 守卫；`customKeyMode` 切页签重置；`lastDeployedRef` 大小写敏感比较。 | 已修：已配置态跳过初始随机键；`useEffect` 补 `busy !== null` 与未绑定部署守卫；提升 `customKeyMode` 受控状态；改用 `sameAddress`/`sameFlAddress`。 |
| P2 | `docs/apyx.md` §14.6 回滚版本、属性名与回归用例未同步最新基线。 | 已修：回滚版本同步为 `v0.219.6`，对齐 `otherModuleOperators` 与 401 本地备份卡，补齐单测与浏览器回归 Test 3。 |
| P3 | `otherModuleOperators` 未 memoize 且缺少另一模块金库地址；重试退避 `sleep` 不支持 `AbortSignal`；高级护栏输入缺 `disabled`。 | 已修：`useMemo` 包含另一模块 `vaultAddress`；`runWithTransientBindRetry` 支持 `AbortSignal` 与组件卸载中断；高级护栏全量补齐 `disabled={locked || pending !== null}`。 |

## 二轮增量复审（`8d9eb826..1b65a770`）

结论：首轮 P1-2、P2-1..5 及静态边界（零服务端数据泄露、`ApyxVaultDeployPanel` 独立懒加载分片）均闭环；新发现 P0=1、P1=1、P2=1、P3=0。

| 级别 | 问题 | 处理 |
| --- | --- | --- |
| P0 | `ApyxPage.tsx` 新增的两个 `useMemo` 放在 `if (tab === 'monitor' && !live.data)` 早返回之后，默认进入 `#/apyx` 从 loading 切到 ready 时触发 React Hooks 数量变化崩溃。 | 已修：将 `execState`、`flashState`、新增清零 `useEffect` 与两处 `useMemo` 全部上移至唯一早返回之前。 |
| P1 | `runAutoBind` 在途或重试退避睡眠期间若因后台轮询 401 或切页被卸载，托管 `autoBind.status` 永久停留在 `'binding'`，重新挂载后锁死在转圈状态。 | 已修：挂载初始化时若读到 `'binding'` 自动降级为可重试 `'failed'`；`runAutoBind` 卸载后若请求在后台成功仍补记本机身份、`onCommit` 并清零内存会话，报错退出时仅当同金库仍为 `'binding'` 才安全回落为 `'failed'`。 |
| P2 | 切页或跨标签页完成绑定后服务端变为 `configured: true`，托管 `DeploySessionMemory` 未主动清零内存热私钥与 `lastDeployed`，后续 401 会误弹恢复卡。 | 已修：`ApyxPage.tsx` 监听 `cowConfigured`/`flashConfigured` 为 `true` 时立即清零托管会话；`ApyxWalletTab` 已配置时跳过回写并在 `false -> true` 跳变时清零本地密钥状态（保留一次性 `deployedProfile` 下载提示）。 |

## 三轮增量复审（`1b65a770..cd6ae777`）

结论：二轮 P0-1、P1-1、P2-1 全部闭环，CoW/Loop 两侧状态恢复对称，新增浏览器第 4 组回归测试有效。**新发现：P0=0、P1=0、P2=0、P3=0**，满足 R3 合并门槛，同意放行。

## 已运行验证

- 类型检查：`pnpm check` 通过。
- 前端构建：`pnpm build:web` 通过（确认 `ApyxVaultDeployPanel` 仍打包为独立懒加载分片，零静态泄漏）。
- 单元测试：`node --experimental-strip-types --test --test-reporter=dot test/apyx-vault-deploy.test.ts test/apyx-page.test.ts test/apyx-flash-loop-page.test.ts` 全部通过。
- 真实无头 Chrome 浏览器验收（1280×800 与 390×844，含零内联 `style=` 与零横向溢出断言）：
  - `node --experimental-strip-types --test --test-reporter=dot web/browser/apyx-vault-binding.test.mjs` 通过。
  - `node --experimental-strip-types --test --test-reporter=spec web/browser/apyx-vault-deploy.test.mjs` 4/4 通过（覆盖 CoW 3 步部署+409 瞬态重试绑定、循环贷失败保钥重试与刷新失钥不误绑、401 本地备份卡+重连+跨标签页 `storage`+跨模块互斥+非法 RPC 拦截、以及监控页 loading→ready+退避切页恢复+外部绑定清零内存会话）。

## 未运行（交由 Ubuntu CI）

- `pnpm test` 全量测试及 Linux 安装/systemd 验收，随主线推送自动在 Ubuntu CI 运行。
