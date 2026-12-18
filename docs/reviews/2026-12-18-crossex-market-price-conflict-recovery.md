# CrossEx 市价对冲参考价兼容与委托冲突人工解困

2026-12-18，R3。回滚目标为 `v0.319.1`（已核实正式锁定版，8 个附件完整；无 SQLite DDL 变化，兼容线上 `v0.318.2` 直接升级与回滚）。回滚前须停止活动任务并按原号核清在途委托、挂单与残腿，保留原账本与凭据文件。

## 背景与范围

- **线上根因**：`v0.318.2` 生产任务（UID `61719534`、任务 `e3db1e95-8382-4297-9519-21559c5d9ef5`）在 `BINANCE_FUTURE_KORU_USDT` 发出的 `MARKET`/`IOC` 市价对冲单（`2245190878260224`）已全额成交（`executed_qty: "10"`、`executed_avg_price: "6.24"`），但 Gate CrossEx 在 `GET /orders/{id}` 与 `GET /history_orders` 中为该市价单回显了非零参考价 `price: "6.241"`。旧客户端只允许市价单 `price` 为空、`"0"` 或等于 `executed_avg_price`，触发 `OrderEvidence` 并永久写入 `iocEvidence.pendingConflict = true`。由于冲突标记不被自动清除、所有控制操作被在途 `job.ioc` 拦截，且前端 `refusalHints` 漏掉冲突类 409 文案，页面陷入“提示点击核对 -> 409 拒绝但只显示原请求已拒绝”的死循环。
- **改动文件**：`src/crossex/{types,client,evidence,rpi,execution,service}.ts`、`src/read-projections.ts`、`web/src/crossex/{crossex-form.ts,use-crossex.ts,CrossExAccount.tsx}`、`test/crossex-{client,ws,rpi,execution}.test.ts`、`web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs`、`docs/crossex.md`、`docs/module-index.md`、`LESSONS.md` 及本文件。不改 SQLite 表结构，不新增 HTTP 路由，不放宽只读令牌权限与脱敏集合。
- **提交与对齐记录**：
  - 首轮独立深审基线：`1d876cab..b1feb4ab`（`v0.319.1` 之上），高深度只读审查子代理（独立上下文）核查市价单解析与 `LIMIT`/`MARKET` 隔离、`tick()`/`reconcile` 拒绝不变量、`resolve-conflict` 终态与 3 秒双读状态机、`handoff-conflict` 120 秒冷却与不写假成交不变量，以及鉴权/Step-Up/只读脱敏/前后端契约。结论：**P0=0、P1=0、P2=3、P3=1**。
  - 首轮修复提交：`b1feb4ab..45896032`。新开轻量级只读增量审查子代理仅审该增量区间、直接调用方及测试断言。结论：**P0=0、P1=0、P2=0、P3=0**，无需升级深审，4 项闭环清单全部真实闭环且无回归。
  - 合入前主线推进至 `82754e28`（`v0.321.0`，含总览与 Cap YT 变更，与 CrossEx 文件零重叠）。干净变基至 `82754e28` 后，功能基线对应 `f95cf6b8`（稳定 `patch-id` `b93ad4e3f84f...`，与 `b1feb4ab` 完全一致），修复提交对应 `6dae0b36`（稳定 `patch-id` `f81bb4e980a4...`，与 `45896032` 完全一致）。

## 审查发现与处置

| 编号与级别 | 问题与影响 | 处置与失败路径验证 |
| --- | --- | --- |
| P2-1 | 缺少 `validateReport(..., { allowConflict: true })` 的 `order.at < pendingUpdate` 边界测试、`action: 'close'` 方向 `resolve-conflict`、3 秒窗口中并发 `book.revision` 漂移、`reads.settle`/`settleJob` 超过 6000 ms 读数过期，以及 `handoff-conflict` 间隔不足与 `cmd.hash` 防篡改用例 | 已在 `test/crossex-client.test.ts` 与 `test/crossex-rpi.test.ts` 补齐全部失败路径与边界断言；增量复审核验均非空壳断言 |
| P2-2 | 前端 `refusalHints` 漏掉 5 条后端可达的 409 文案（批次/模式不符、Linux UID 锁、接管账户变化、停机禁追加委托） | 已在 `web/src/crossex/crossex-form.ts` 补全并在 `web/test/crossex-form.test.mjs` 逐条断言，增量复审核对与后端文案逐字一致 |
| P2-3 | 须同步 `origin/main`、模块索引与回滚版本并落盘 R3 审查记录 | 已同步 `docs/crossex.md`、`docs/module-index.md`，变基至最新主线 `82754e28`，并补齐本审查记录 |
| P3-1 | `src/crossex/rpi.ts` 的 `applyMakerTerminalDraft` 对 `job.makerFilled` 使用非空断言 `!` | 改为 `job.makerFilled ?? '0'`，与 `src/crossex/execution.ts` 的 `verifyResolveConflict` 口径统一，增量复审核查两个直接调用方无回归 |

## 已运行与未运行检查

- **已运行（Windows 原生 Node / pnpm，未使用 WSL）**：
  - 功能基线 `b1feb4ab`：`node scripts/check.mjs`、`pnpm build:web`、`node --test --test-reporter=dot test/crossex-client.test.ts test/crossex-ws.test.ts test/crossex-rpi.test.ts test/crossex-execution.test.ts test/crossex-history.test.ts test/read-token.test.ts web/test/crossex-form.test.mjs`、`node --test --test-reporter=dot web/browser/crossex.test.mjs`（全部 12 项，含 1280/390 双视口冲突解困与升级抢救流程）全部通过。
  - 增量修复 `45896032`：`node scripts/check.mjs`、`pnpm build:web`、`node --test --test-reporter=dot test/crossex-client.test.ts test/crossex-rpi.test.ts web/test/crossex-form.test.mjs`、`node --test --test-reporter=dot test/crossex-ws.test.ts test/crossex-execution.test.ts test/read-token.test.ts`、`node --test --test-reporter=dot --test-name-pattern "冲突死循环解困" web/browser/crossex.test.mjs`、`git diff --check` 全部通过。
  - 变基至 `82754e28` 后：`node scripts/check.mjs`、`pnpm build:web` 复跑通过。
- **未运行及原因**：
  - 未直接访问真实 Gate CrossEx 线上账户接口，未对服务器执行 SSH/部署；待正式版发布后由用户自行更新服务器并在 `#/crossex` 执行「核实并结清冲突委托」验收。
  - Linux 全量测试、跨平台构建与正式版签名由发布提交触发的 GitHub Actions `ci.yml` 与 `release.yml` 把关。
