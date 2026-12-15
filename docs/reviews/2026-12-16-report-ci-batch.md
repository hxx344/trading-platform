# 日报异常复核与浏览器 CI 调度

2026-12-16，R2。日报涉及只读采集、提示词和历史记忆，CI 涉及测试调度及计时。回滚至 `v0.287.0` 即可，无数据库迁移或配置变更。旧版忽略记忆 JSON 的可选 `lastSeenAt`。

## 范围与证据

- 日报 `d2e38fc9..0ad3fcdf`，涉及 `src/daily-report/{collector,delta,prompt}.ts`、`src/service/daily-report-wiring.ts`、`test/daily-report-delta.test.ts`、`docs/daily-report.md`。采集异常、实际业务异常和无法复核的旧项分别报告。同日重跑和跨日记忆沿用最后确认的数据。
- CI `0ad3fcdf..571dac91`，涉及 `.github/workflows/ci.yml`、`scripts/test-browser.{mjs,d.mts}`、`scripts/test-durations.json`、`test/ci-workflow-guard.test.ts`、`web/browser/{fixture.mjs,apyx-vault-deploy.test.mjs}`、`docs/frontend.md`。
- [#155](https://github.com/hxx344/trading-platform/issues/155) 的[基线运行](https://github.com/hxx344/trading-platform/actions/runs/49508937752)用时 98 秒。三片作业 68、81、85 秒，Node 报告 34.11、36.19、42.56 秒。[第三片](https://github.com/hxx344/trading-platform/actions/runs/49508937752/job/152418399555)缓存均命中，Vite 621 毫秒，版本读取 5.33 秒。冻结快照中 XYZ 权重 17447 毫秒、Apyx 部署 16103 毫秒。原分片把两者排在同一片，[Node 命令行又按路径重排](https://github.com/nodejs/node/blob/v24.15.0/lib/internal/test_runner/runner.js#L131-L148)，XYZ 最后启动。
- 按六个可用进程回放这份快照，两者分别进入第三片与第一片。默认运行器按传入顺序启动，仍执行三个浏览器分片、六个单测分片，共用不可变快照，保留发布的两个并发槽和原有门禁。上述运行的快照也用于刷新浏览器静态回退表，并补齐日报与 XYZ 的两条缺失单测耗时。
- [后续主线样本](https://github.com/hxx344/trading-platform/actions/runs/49617183012)用时 91 秒，提交为 `9cbc2381`，不含本批修复。两次运行都不能证明修改后达到 75 秒。

## 独立只读审查

两路首审固定范围 `d2e38fc9..571dac91`，按日报、CI 分工。无 P0，发现三项 P1 和三项 P2。修复范围 `571dac91..fe9f8dfb`，另涉及 `src/daily-report/{schema,store}.ts` 和 `scripts/test-timing-reporter.mjs`。

| 级别 | 触发与后果 | 修复和验证 |
| --- | --- | --- |
| P1 | 服务连接从断开进入检测中，或任务循环刚启动，空故障列表误清旧项 | 保留未知值，验证 down → unknown → ok、缺字段及初始零值 |
| P1 | 期权或资金费重启、重置时空错误可能伴随旧成功记录 | 核对上次故障后的有效成功时间和资金费运行状态，覆盖同日、跨日、未来时间、旧版记忆及存取 |
| P1 | 不可用的 DEX 子视图带有缓存故障，刷新了旧证据 | 排除失效的子视图，保留其他有效视图，验证缓存急停和盈亏不会当作新读数 |
| P2 | 断档后再次确认的标题暗示连续存在 | 按确认天数选择标题，验证缺测后提示词 |
| P2 | 子目录启动时计时文件的键可能缺失或错位 | 传入仓库根目录，验证子目录启动、失败退出及单测 CLI 报告器兼容 |
| P2 | Apyx 重试提示和成功态串行等待可能延长超时 | 并行等待提示和成功态，保留原 10 秒上限，实测交由集成验收 |

另一路独立只读复审仅看 `571dac91..fe9f8dfb`、改动函数、直接调用方及对应测试。确认六项意见均已在代码中闭环，未发现新增阻断项。复审核对了提示词和记忆共用的恢复判定、SQLite 记忆兼容性以及两种计时入口。

## 验证范围

- Windows 原生 Node 24.22.1，`node --test test/daily-report-delta.test.ts test/daily-report-collector.test.ts test/daily-report-service.test.ts` 首轮 20 项、修复后 22 项通过。
- `node --test test/ci-workflow-guard.test.ts` 首轮 8 项通过。修复后 `node --test --test-name-pattern='浏览器运行器|工作流静态|分片合并' test/ci-workflow-guard.test.ts` 通过 3 项。其余项目未受增量影响，复用首轮结果。运行器用临时文件测试，无需启动 Chrome。
- `git diff --check` 通过。本工作树未运行全仓类型检查、页面构建、真实浏览器、Ubuntu CI 和发布，由主会话统一执行。工作流变更会触发 systemd 专项，75 秒预算需在常规主线上实测。未使用 WSL、真实服务或账户。
