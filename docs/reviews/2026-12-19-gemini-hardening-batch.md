# R3 独立审查记录：多模块并发与边界安全加固（Gemini 变更包核验合入）

- **日期**：2026-12-19
- **目标版本**：`v0.329.2`（回滚基线：`v0.329.1`，已核实 GitHub Release 非草稿且 8 项签名与安装附件齐全）
- **风险等级**：R3（涉及 `contracts/MevExecutor.sol` 与字节码产物 `src/mev/executor-artifact.ts`、Binance/Bybit/Bitget/Lighter/OKX 实盘连接器写路径与低延迟 WS、Step-Up/审计日志与 HTTP 写请求早断边界、资产库与行情缓存持久化，以及 Linux 灾备与 `main_watch` 守护脚本）
- **提交链**：
  - 基准：`caf737a3`（`v0.329.1`）
  - 功能基线：`fc8589a7`（基于 `v0.328.5` 变更包逐文件核对、变基至 `v0.329.1` 保留 CrossEx 多组合与 Step-Up 路由、修复离线包 7 处语法/类型/并发瑕疵并运行 `node scripts/mev-compile.ts` 同步合约字节码产物）
  - 首审修复：`0fb5d754`（关闭 P1-1 与 P2-1 ~ P2-5，补齐失败路径与浏览器回归用例）
  - 复审收尾：`1d0f34c6`（关闭复审新发现 2 项 P2）

## 1. 范围与变更摘要

1. **MEV 合约与模拟定量**：`contracts/MevExecutor.sol` 在 V3（L416）与 V4（L490）补齐 `amountIn > type(int256).max` 溢出保护并重新编译 `src/mev/executor-artifact.ts`；`src/mev/simulate.ts` 限制 `gridSizes`/`refineSizes`/`bestSize` 不超过 `INT256_MAX` 且拦截非有限浮点；`src/mev/store.ts` 保护异常回滚。
2. **实盘连接器与 WS**：`src/live/values.ts` 抽取 `sameLiveCredentials`、`createPageCursorGuard`、`isPlainCodeMsgRefusal`、`isBybitWriteRefusal`（严格校验显式整数错误码，拒绝空对象误判）；`src/live/{binance,bybit,okx}.ts` 增加校时重发前凭据轮换守卫与写拒单全字段核验；`src/live/{bitget,bybit,lighter}.ts` 统一多步分页游标环检测；`src/live/low-latency-ws.ts` 采用 1024B CSPRNG 掩码池与 64 KiB 稳态游标接收缓冲。
3. **鉴权、审计与 CSV 中和**：`src/security/step-up.ts` 保留 `v0.329.0` CrossEx 二次校验路由并新增同 IP 互斥与全局并发上限 4；`src/http.ts` 补齐写请求客户端未完成响应即断开时的单条 `statusCode=0 / outcome=error (aborted)` 审计记录；`src/security/http.ts` 动态调整大账本审计链核验缓存 TTL；`src/core/log-ring.ts`、`src/replay/http.ts`、`src/security/audit-log.ts` 与 `web/src/operations/logs-query-model.ts` 统一 `/^[\s]*[\t=+\-@]/` CSV 公式注入中和。
4. **存储与并发稳定性**：`src/asset/db.ts` 增加 256 条预编译语句 LRU 缓存并在 `close()` 清理；`src/asset/{deposit-proof-guard,gate-deposit-proof,wallet-deposit-source}.ts` 抽取共享限流/槽位淘汰与防未处理拒绝单飞辅助；`src/monitor/perpetual-cache.ts` 将延迟裁剪计数推进移至 `COMMIT` 之后并保护回滚；`src/runtime.ts`、`src/exdiv-arb/scheduler.ts`、`src/funding-arb/tracking-archive.ts`、`src/apyx/flash-loop/reconcile-tx.ts`、`src/service/metrics-sqlite.ts`、`src/varlighter/{maker-engine,margin-guardian}.ts`、`src/crossex/books.ts` 与 `web/src/operations/LogsPage.tsx`（切至 `useLiveResource` 并补齐 10s 超时与失效清空）逐项加固。
5. **Linux 灾备与守护**：`deploy/backup.sh` 禁止 `TP_BACKUP_WORK_TMPDIR` 不可写时静默回退 `/tmp` 并收紧归档/校验和落地顺序；`deploy/restore.sh` 通过 fd 3 传递 `restore_helper.py` 并以干净全局字典 `exec`；`deploy/test-backup.sh` 补齐真实分支演练；`deploy/main-watch/main_watch.py` 为状态落盘补齐文件与 POSIX 父目录 `fsync`。

## 2. 独立只读 R3 审查与复审关闭清单

### 首轮独立 R3 审查（高深度隔离上下文，审查区间 `origin/main..fc8589a7`）

- 结论：有条件通过（P0 = 0，P1 = 1，P2 = 5）

| 编号 | 级别 | 位置 | 问题摘要 | 处置与关闭证据 |
| --- | --- | --- | --- | --- |
| P1-1 | P1 | `web/src/operations/LogsPage.tsx` | `lastControlItems` ref 在 401/403/423 或 `READ_SESSION_EXPIRED` 清空 `controlResource.data` 后仍兜底回显旧控制面日志，绕过共享读取层失效契约 | 已于 `0fb5d754` 删除 `lastControlItems` ref，直接由 `controlResource.data` 派生（500 瞬时故障保留旧值，401/403/423 立即清空），并补充浏览器回归用例 |
| P2-1 | P2 | `test/mev-contract.test.ts` | 原溢出用例在入口即被 `BadPath()` 拦截，未命中新增的 V3 L416 / V4 L490 `BadPool()` | 已于 `0fb5d754` 通过 `curveCryptoPool` 输出 `> int256.max` 分别真实命中 V3/V4 中间跳 `BadPool()` |
| P2-2 | P2 | `test/live-binance.test.ts`、`test/live-bybit.test.ts` | Binance 单测使用非 `KNOWN_REJECTIONS` 码 `-2010`，且缺少校时期间凭据轮换拦截用例 | 已于 `0fb5d754` 改用真实拒单码 `-2019` 做 `rejected` / `uncertain` 对照，并补充 Binance/Bybit 校时轮换拦截用例 |
| P2-3 | P2 | `src/live/bitget.ts` | `account()` 活动委托分页仍使用单步游标比较，未与 `fillsOf()` 统一 | 已于 `0fb5d754` 统一接入 `createPageCursorGuard` |
| P2-4 | P2 | `deploy/restore.sh`、`deploy/test-backup.sh` | `TEST_MODE=1` 绕过 `fd_boot` + fd 3，且 `ro_work` 未真正进入 `cmd_snapshot_sqlite` | 已于 `0fb5d754` 在 `TEST_MODE=1` 走同一 `fd_boot` 路径，并在 `test-backup.sh` 直测 `cmd_snapshot_sqlite` 命中精确报错 |
| P2-5 | P2 | `src/core/log-ring.ts` | CSV 中和正则由原 `replay/http.ts` 的 `\s` 略收窄为 `[ \t]` | 已于 `0fb5d754` 恢复 `/^[\s]*[\t=+\-@]/` 并补测 `\u00a0` 与 `\f` |

### 第二轮独立 R3 增量复审（新会话，审查区间 `fc8589a7..0fb5d754`）

- 结论：**通过（P0 = 0，P1 = 0）**；检出 2 项 1 行级 P2 均于 `1d0f34c6` 当场修清并复测通过：
  - `web/browser/observability-logs.test.mjs` 401 回归检索词由 `'trigger-expire'` 改为命中缓存行的 `'控制面'`，消除客户端筛选导致的假绿风险；
  - `web/src/operations/logs-query-model.ts` 前端 CSV 中和镜像正则同步对齐为 `/^[\s]*[\t=+\-@]/`。

## 3. 验证与门禁证据

- **Windows 原生检查**（`1d0f34c6`）：`node scripts/mev-compile.ts`、`node scripts/check.mjs`、`pnpm lint:ts`（1191 生产 / 521 测试，0 违规）、`pnpm build:web`、`python deploy/main-watch/test_main_watch.py`（26/26）、受影响节点单测及 `web/browser/observability-logs.test.mjs`（1280/390 与 500 保留 / 401 立即清空回归）全部通过。
- **Linux 预验 CI（Ubuntu 24.04）**：非主线预验分支 `codex/preflight-1d0f34c6` 触发 Run [`50510467778`](https://github.com/hxx344/trading-platform/actions/runs/50510467778)，**28 个启用作业全绿通过**（含 `lint` 的 `shellcheck deploy/*.sh` 与 `test_main_watch.py` POSIX `fsync`、`check`、`install` 全分片及 `deploy/test-backup.sh`、`watch (fresh/upgrade)`、`test (1..6)` 全仓单测含 OKX Linux 进程锁、`web-browser (1..3)` 与 `platform-systemd` 9 项真实 systemd 验收）。
- **未运行项**：真实交易所/链上接口与 `probes/`（按实盘安全红线全程使用替身与隔离数据验收）。
