# CrossEx 已结清委托 open_orders 索引滞留识别与有界重试

2026-12-19，R3。回滚版本为 **`v0.326.0`**（基线 `302113eb`，无 SQLite DDL 与配置迁移）。回滚前须停止所有运行中、暂停或待核对的 CrossEx 任务，核清全部 `job.pending` / `job.ioc`、挂单与双腿实仓/残腿，保留原账本与凭据目录即可回退。

## 范围与审查

- **提交区间与文件**：
  - 实际代码区间：`302113eb..ee16cd34`，其中首审基线 `302113eb..65a89ff9`（`R1_SHA` = `65a89ff9`），首审缺陷修复 `65a89ff9..ee16cd34`（`FIX1_SHA` = `ee16cd34`），外加本审查记录与经验留痕提交。
  - 涉及文件：`src/crossex/{client,rpi,execution}.ts`、`web/src/crossex/crossex-form.ts`、`test/crossex-{client,rpi,ws}.test.ts`、`web/test/crossex-form.test.mjs`、`docs/crossex.md`、`docs/module-index.md`、`LESSONS.md` 及本审查记录。
- **方案边界**：针对线上普通 Maker 任务 `e3db1e95-8382-4297-9519-21559c5d9ef5`（Gate 订单 `2245235925101568` 全成且 Binance 市价单 `2245235929271552` 在 128ms 内对冲全成后，收尾核仓 +205ms 读 `GET /crossex/open_orders` 因读写最终一致性滞留旧单，被首读误判为外部挂单并转入 `review`），在普通 Maker / RPI 的批尾核仓、追价间隙、活单周期跟踪、对冲前读仓及 `reconcile` 恢复复核中，严格识别 10 秒单调时间窗内本任务已结清委托的滞留记录并按 `[0, 150, 350, 600, 900]` ms（最多 5 次、累计 2 秒）有界重读直至清零。命中滞留时绝不静默过滤放行、绝不更新 `fast` 账户基线或调用 `checkRest`/`refresh`；`confirmedAccount` 保持持仓滞后（3 次）与挂单滞留（5 次）双独立有界计数。未改 SQLite 表结构、`Plan`/`State`/`Runtime` 契约、HTTP 路由与鉴权/Step-Up、双 FOK 与一键平衡的 `waitOwned`、冲突/查无/外部全平/杠杆及启动前零挂单 0 重试硬约束、前端轮询过期保护逻辑与页面布局。
- **两轮独立只读审查**：
  1. **首轮高深度 R3 审查**（独立只读子代理，隔离作者上下文，审查 `302113eb..65a89ff9` 并对照 `LESSONS.md` 与 `docs/crossex.md`）：发现 **0 P0、1 P1、2 P2、0 P3**。
  2. **第二轮轻量增量复审**（新开独立只读子代理，仅看 `65a89ff9..ee16cd34`、3 项闭环清单与新增失败路径测试）：逐项核实全部 3 项已完整闭合且断言命中真实目标路径，结论 **0 P0、0 P1、0 P2、0 P3**，放行合入。

## 发现与处置

| 级别与编号 | 触发与风险 | 修复与失败路径验证 |
| --- | --- | --- |
| P1 | `test/crossex-ws.test.ts` 新增两条用例在 `nextTrack`（2000ms）触发前即由 `fast.dispatch()` 结束，导致 `liveAccountWithRetry`、活单与滞留单共存、`readPositions`、`readIdleAccount`、多活单拒绝及 `rt.stopping()` 退避早退缺乏真实集成覆盖 | 在 `test/crossex-ws.test.ts` 补齐触发真实 `nextTrack` 周期跟踪与单调重试计数、活单与滞留单共存、多活单 0 重试拒绝、`readPositions` 全成终态滞留重试、追价间隙 `readIdleAccount` 滞留重试及 `beginStop` 退避早退等用例，并在 `test/crossex-rpi.test.ts` 补齐 `confirmedAccount` 退避期间停服早退用例 |
| P2-1 | 常驻 WS 收到已验真全成 `terminalPush`（`FILLED` 且 `filled === qty`，Binance `creditOnly` 或 OKX `retain` 路径暂留 `job.pending` 进入 `hedge()`）时，未先记入 `settledInBatch`；若此时 `hedge()` 回退 `readPositions` 遭遇 `open_orders` 滞留该单 `FILLED` 终态，会 0 重试抛出 `TerminalOpenOrdersError` 误入 `review` | `src/crossex/rpi.ts` 在全成 `FILLED` 暂留分支经 `applyReport` 落盘后先记入 `settledInBatch`，`liveAccount` 仅当 `open.terminal && open.status === 'FILLED'` 且 `settledInBatch` 存在字段完全一致的全成记录时将其识别为滞留（非全成 `CANCELLED` 暂留单保持 0 重试）。覆以 `test/crossex-ws.test.ts`（Binance `creditOnly` 与 OKX `retain` 双路径终态滞留收敛，以及非全成 `CANCELLED` 暂留 0 重试拦截） |
| P2-2 | `liveAccountWithRetry`、`readAccountAfterSettled` 与 `confirmedAccount` 在 `await rt.pause(...)` 唤醒后未再次检查 `rt.stopping()`，关停信号在退避等待期间到达后会多发起一次无效 REST 读账户 | 三处退避逻辑在 `await rt.pause(...)` 唤醒后均追加 `rt.stopping()` 二次检查并立即早退，缩短关停排空耗时。覆以 `test/crossex-rpi.test.ts` 与 `test/crossex-ws.test.ts` 停服早退用例 |

## 验收结果与未验证项

环境：Windows 原生 Node / pnpm 11.25.0（未启用 WSL）。

### 1. 最终代码检查

- `pnpm check`：通过（`ee16cd34` 及本留痕文档提交，含文档链接与 TypeScript 类型检查）
- `pnpm lint:ts`：通过（`ee16cd34`，生产文件 1178 个、测试文件 516 个，0 违规）
- `node --test --test-reporter=dot test/crossex-rpi.test.ts`：通过（`ee16cd34`）
- `node --test --test-reporter=dot test/crossex-ws.test.ts`：通过（`ee16cd34`）
- `pnpm build:web`：通过（`65a89ff9`，后续未改动 `web/`）
- `node --test --test-reporter=dot test/crossex-client.test.ts test/crossex-execution.test.ts web/test/crossex-form.test.mjs`：通过（`65a89ff9`，后续未改动对应源码与测试）

### 2. 未验证项与边界说明

- **未实盘验证**：本机仅使用隔离 SQLite 与交易所替身验证，未调用真实 Gate CrossEx 线上私有接口；真实 `GET /crossex/open_orders` 在成交/撤单后的最大索引滞留时长分布留待发版后线上观测。
- **Linux 全量回归**：Windows 本地未运行 POSIX / Linux 专项测试与全仓 `pnpm test`，交由正式发布 SHA 的 GitHub Actions 主线 CI（`ci.yml`）与签名发布工作流（`release.yml`）把关。
- **无头浏览器全套验收**：本次前端仅在 `web/src/crossex/crossex-form.ts` 新增 1 条 409 拒绝提示白名单映射（无组件结构、样式与交互改动），已由 `web/test/crossex-form.test.mjs` 与 `pnpm build:web` 覆盖，未重跑全套浏览器套件。
- **服务器部署**：按规则仅完成 GitHub 正式发版，未部署或改动线上服务器。
