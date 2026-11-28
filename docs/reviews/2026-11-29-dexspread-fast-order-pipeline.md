# 代码审查记录：DEX 价差阶段 1 快速下单通道与主循环去阻塞

- 基准提交：`d56422c`（`v0.125.0`，合入前代码审查基于其祖先 `52b2ecf`，其后与 `52b2ecf..d56422c` 无代码重叠且已在合入后重验全套 DEX 测试）
- 目标版本：`v0.126.0`（回滚版本：`v0.125.0`）
- 风险等级：**R3**（涉及实盘下单传输通道、EIP-712 签名实现、状态持久化事务、WAL 检查点调度与 Worker 边界隔离）
- 对应模块文档：[docs/dexspread.md](../dexspread.md) 第 29 节、[docs/live-results.md](../live-results.md)

## 1. 改动文件清单

- 签名与下单传输：`src/aster/eip712.ts`、`src/varlighter/entropy-exec.ts`、`src/varlighter/lighter-private.ts`、`src/varlighter/orders.ts`
- 状态机、存储与引擎：`src/varlighter/live.ts`、`src/varlighter/store.ts`、`src/varlighter/stats.ts`、`src/varlighter/engine.ts`、`src/varlighter/views.ts`、`src/varlighter/order-bench.ts`、`src/dex/host.ts`
- Worker 隔离：`src/varlighter/history-worker.ts`、`src/varlighter/lead-runtime-worker.ts`、`src/varlighter/lead-worker.ts`
- 前端展示：`web/src/varlighter/VarLighterLive.tsx`、`web/src/varlighter/VarLighterOrderBench.tsx`、`web/src/varlighter/varlighter-form.ts`
- 测试：`test/dex-fast-pipeline.test.ts`、`test/dex-orders.test.ts`

## 2. 独立审查与闭环结论

### 第 1 轮 R3 独立只读审查

- 统计：**0 P0，1 P1，6 P2，3 P3**
- 处理情况：
  - 代码侧 1 项 P1、5 项 P2、3 项 P3 已全部修复（包括 `lead-worker.ts` `isAnalyzeJob` 跨 Worker 导入守卫、`lead-runtime-worker.ts` `close()` 竞态与 `ParamsError` 透传、`entropy-exec.ts` `send()` 异常 `drop()` 与顶层错误熔断、`lighter-private.ts` `408`/`499` 与非空 `error` 判定、`live.ts` busy 写库失败回滚与 `>16` 轮 `reschedulePending` 状态跟踪、`engine.ts` 第 18 节先写样本后开仓、切钥 `setImmediate` 防旧回调误关新流、`historyEpoch` 防旧缓存写穿、`historyWorkers` 退出清理等）。
  - 第 6 项 P2 为文档/审查记录补全，已随本轮提交关闭。

### 第 2 轮 R3 独立只读复审

- 统计：**0 P0，0 P1，0 P3**，提出 3 项 P2 并发回归测试缺口：
  1. `live.ts` busy 写库失败回滚与 `>16` 轮 `dirty` 重扫溢出 `reschedulePending`；
  2. `engine.ts` `syncPrivateStreams` 快速切钥场景下旧异步回调不关停新密钥私有流；
  3. `lead-runtime-worker.ts` 关闭与 503 拒绝边界，以及 `historyAsync` 在并发写样本下的 `historyEpoch` 缓存隔离。
- 处置：上述 3 项测试均已补充至 [test/dex-fast-pipeline.test.ts](../../test/dex-fast-pipeline.test.ts) 并全部通过，所有 P0/P1/P2/P3 已闭环。

## 3. 验证证据

- **类型检查、构建与组件摘要（对齐 `d56422c` 后重验）**：
  - `pnpm check && pnpm build:web && node deploy/component-digests.mjs .` -> **通过**
- **DEX 与关联测试（对齐 `d56422c` 后重验）**：
  - `test/dex-fast-pipeline.test.ts`、`test/dex-orders.test.ts`、`test/dex-live.test.ts`、`test/dex-lead.test.ts`、`test/lighter-book-top.test.ts`、`test/varlighter.test.ts`、`test/varlighter-local.test.ts`、`test/dex-order-bench.test.ts`、`test/dex-livekeys.test.ts`、`test/dex-spread-hotpath.test.ts`、`test/dex-accounts.test.ts`、`test/dex-entropy-cost.test.ts`、`test/dex-service.test.ts`、`test/dex-lighter-signer.test.ts`、`test/aster.test.ts`、`test/contract.test.ts`、`test/dex-hyperliquid.test.ts`、`test/boundaries.test.ts`、`test/ci-systemd.test.ts`、`web/test/varlighter-form.test.mjs` -> **通过**
- **浏览器验收（替身后端 `http://127.0.0.1:4797`）**：
  - 在 `1280×800` 与 `390×844` 视口下验证 `#/varlighter/ready`、`#/varlighter/order-bench`、`#/varlighter/detail/...` 页面渲染与通道标签展示（注：其后 `VarLighterOrderBench.tsx` 将列标题 `HTTP P50` 调整为 `提交耗时 P50`，并重新通过 `pnpm check` 与 `pnpm build:web`）。
- **未在本机执行 / 限制**：
  - 真实交易所下单（Entropy WS `post`、Lighter `jsonapi/sendtx`、`warm()` 实测延时与服务长跑指标），已记入 [docs/live-results.md](../live-results.md)。
  - Windows 本机环境下的 `test/service.test.ts` 3 项目录 `fsyncSync` `EPERM`、`test/any-signal.test.ts`（`globSync` 路径分隔符）、`test/read-token.test.ts` POSIX 权限、`install.sh` 与 `systemd` 检查及全仓 CI 交由 GitHub Actions Ubuntu CI 执行。
