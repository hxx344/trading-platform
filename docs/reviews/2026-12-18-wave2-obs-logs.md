# Wave 2：时序指标持久化趋势与跨四服务日志检索和 Trace 链路串联（obs-logs）

2026-12-18，R2。回滚基线：**`v0.310.0`**（主工作树开工前按 `AGENTS.md` 快进对齐最新 `origin/main` `0e43e22c` / `v0.310.0`；原计划集成基线为 `v0.309.0` / `e5d82e13`，研发分叉基线为 `v0.307.1` / `25015fe5`）。新增独立只读采集库 `metrics-history.sqlite`，`logs.sqlite` 仅追加两个可空列（`source`、`trace_id`），不改交易执行、鉴权边界、主库结构或 `deploy/` 单元配置；回退至 `v0.310.0` 后旧版打开和写入原 `logs.sqlite` 零崩溃，无需任何手工迁移。详见 [docs/observability.md](../observability.md) 第 7 节。

## 范围与方法

- 独立只读审查与跨审：
  - 首路审查：由 `w2-verifier-sec` 审查 `swarm-w2-obs-logs-b3bbe3d0` 首版 `25015fe5..6c720f0d`（`R1_SHA=6c720f0d`，#57，确认四进程隔离、权限脱敏、CSV 防注入与单测/浏览器验收，并登记 2 项 P2）。
  - 二路深度复审：由 `w2-verifier-risk` 独立复核 `6c720f0d`（#59），检出 2 项 P1 阻断项与 2 项 P2 改进项并暂缓合入；作者完成增量修复后打 `FIX1_SHA=8406e1bf`（#68），由 `w2-verifier-risk` 按增量复审规范完成 `6c720f0d..8406e1bf` 复审批准（#71，P0=0、P1=0、P2=0）。
- 主工作树合入：在 `fe6ca20c`（`w2-sec-audit`）之上 cherry-pick 至 `f3cd1caf`（首版，仅在 `src/service/main.ts` 装配失败清理数组中解决 1 处合并行冲突，同时保留 `security.close()` 与 `obs.close()`）与 `f5a70eed`（增量修复，零冲突）。确认共用文件 `src/http.ts`（`serveModule` `reply.kind === 'text'` 与安全守卫/审计）及 `src/control/main.ts`（`x-pa-stepup-token` 转发与 `/api/logs/control` `CONTROL_HEADER` 拦截）双方逻辑完整共存。
- 实际改动文件（`git diff --name-only fe6ca20c..f5a70eed`，共 30 个）：
  - 新增（11 个）：`src/core/log-ring.ts`、`src/service/{log-aggregator,metrics-history,obs-wiring}.ts`、`test/metrics-and-logs.test.ts`、`web/browser/observability-logs.test.mjs`、`web/src/MetricsTrendPanel.tsx`、`web/src/{logs-query-model,metrics-trend-model}.ts`、`web/src/{logs-page,metrics-trend}.css`
  - 修改（19 个）：`docs/observability.md`、`src/control/main.ts`、`src/dex/{ipc,main,server}.ts`、`src/market/{ipc,main,server}.ts`、`src/{http,http-operations,module-routes}.ts`、`src/service/{main,service-log}.ts`、`web/browser/{loading-fixture,loading.test}.mjs`、`web/src/{LogsPage,StatusPage}.tsx`、`web/src/{paged-history,types}.ts`

## 审查发现与增量闭环（#57 -> #59 -> #68 -> #71）

| 等级与编号 | 触发与影响 | 修复与失败路径验证（`6c720f0d..8406e1bf` / `f5a70eed`） |
| --- | --- | --- |
| P1-1 | `src/control/main.ts` 原按 `EXECUTION_HEADER` 匹配拦截 `/api/logs/control`，但普通 200 路由不回写该头导致分支恒为死代码；且 `web/src/LogsPage.tsx` 未接入 `/api/logs/control`，真实拆分部署入口无法展示控制面日志 | `src/http-operations.ts` 校验会话与参数后经 `kind: 'text'` 回写 `CONTROL_HEADER: '1'`，`src/control/main.ts` 改为校验 `upstream.statusCode === 200 && upstream.headers[CONTROL_HEADER] === '1'` 后返回 `{ source: 'control', available: true, items }`（对外不泄露内部头）；`LogsPage.tsx` 与 `logs-query-model.ts` 接入 `/api/logs/control` 并在单进程/404 时平滑降级；补真实 `createControl` + `createExecutorServer` 集成单测（401/403/400/503/200）及真实拆分控制面双视口浏览器验收 |
| P1-2 | `src/service/metrics-history.ts` 对已降采样后的 `points`（7d 每桶 42 分钟且取 `max`/`sum`）直接跑 1 分钟标定的 5/10 桶“近期”预警，导致长窗口误报；另 `downsamplePoints` 在 `row.ts === to` 时产生 241 桶越界 | `query()` 改传 `buildAlertPoints(stored, to)` 原始 1 分钟样本，RSS / loop p99 / 429-403 固定评近 5 分钟、WS 重连固定评近 10 分钟、SQLite 净增长保留查询区间首尾，同时修正 `downsamplePoints` 上界越界；补 1h/7d 预警口径一致性回归单测 |
| P2-1 | `src/service/log-aggregator.ts` 检测到远端 `market`/`dex` 换新 `instance` 重启时仅置 `lastSeq=0` 待下轮拉取（若新 `seq > oldLastSeq` 会跳过启动初期行）；共享 `inFlightSync` 被首个客户端中止时推进 3s 冷却窗 | 检测到 `remoteInstance !== cursor.instance && requestedSince > 0` 时复用 2s `callSignal` 立即补拉 `since: 0`；共享同步任务独立超时并与单请求中止信号解耦；补远端重启补拉回归单测（`[0, 3, 0]` 完整入库） |
| P2-2 | `GET /api/logs?format=json` 原仅限 2,000 行未对齐文档声明的 2 MiB 字节上限 | `src/core/log-ring.ts` 新增 `formatLogsJson` 实施 2,000 行 + 2 MiB 双上限并维护 `count`/`truncated`/`next`，`src/http-operations.ts` 与前端合并导出同步接入并补 1,500 条大日志严格 `<= 2 MiB` 回归测试 |

增量复审确认 P0=0、P1=0、P2=0（#71）。

## 已运行

- **独立复审实测（`swarm-w2-obs-logs-b3bbe3d0` / `8406e1bf`，#71）**：
  - `pnpm check`：0 报错；`pnpm run lint:ts`：生产 1122 / 测试 506，0 违规；`pnpm build:web`：通过。
  - `node --test` 8 套核心与关联单测（`metrics-and-logs` / `architecture` / `logs` / `read-token` / `control-transport` / `control-update` / `execution-socket` / `any-signal`）全通过。
  - `TP_WEB_TEST_DIST=web/dist node --test web/browser/observability-logs.test.mjs web/browser/sidebar.test.mjs web/browser/loading.test.mjs`：9/9 通过（1280/390 双视口 0 溢出、0 内联 `style=`，已目视核验双截图及 4 进程 Trace 串联）。
- **主工作树联合合入后回归（`0e43e22c..f5a70eed`，含 `w2-sec-audit` + `w2-obs-logs`）**：
  - `pnpm check`：0 报错（退出码 0）。
  - `pnpm run lint:ts`：通过（生产文件 1135 个、测试文件 510 个，0 违规，`as unknown as` 114/114，遗留 `any` 2/2，耗时 2225 ms）。
  - `pnpm build:web`：通过（2342 modules，524 ms；`LogsPage` CSS 独立懒加载 4.84 kB）。
  - 13 套联合单测（`security-audit` / `metrics-and-logs` / `architecture` / `logs` / `read-token` / `read-token-runtime` / `http` / `control-transport` / `control-update` / `execution-socket` / `workspace-nav` / `lint-ts` / `executor-modules`）：156 通过 / 0 失败 / 3 跳过（1 项 Linux 专属文件属主权限、2 项缺 `v0.166.2` 旧版源码，耗时 25.43 s）。
  - 5 套联合浏览器验收（`$env:TP_WEB_TEST_DIST='web/dist'; node --test --test-timeout=90000 web/browser/security-audit.test.mjs web/browser/observability-logs.test.mjs web/browser/session.test.mjs web/browser/sidebar.test.mjs web/browser/loading.test.mjs`）：16/16 通过（0 失败、0 跳过，耗时 14.09 s，首屏预算 389,475 B / gzip 117,730 B 通过）。

## 未运行

- Linux `systemd` 真实四进程运行态与完整 GitHub Actions Linux CI（当前为 Windows PowerShell 5.1 本机环境，待推送主线后由 Linux CI 验收）。
