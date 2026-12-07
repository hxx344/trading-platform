# CI 构建耗时退化治理与自动发现、动态自平衡闭环

2026-12-08，R2（对 `signal-runtime` 触发边界与 `workflow_run` 安全边界按 R3 严谨度复核）。范围为 `2657a32b..HEAD` 的 `.github/workflows/ci.yml`、`.github/workflows/ci-perf-guard.yml`、`.gitignore`、`package.json`、`deploy/test-{install,watch-systemd,platform-systemd,dex-handoff}.sh`、`scripts/{ci-signal-plan,ci-systemd,ci-perf-audit,test-timing-reporter,test-browser}.*`、`scripts/test.ts`、`scripts/test-durations.json`、`test/ci-{systemd,signal-plan,workflow-guard}.test.ts`、`AGENTS.md`、`.claude/skills/release/SKILL.md` 及 `docs/{frontend,observability,watch}.md`。不改动任何 `src/` 生产逻辑、`deploy/install.sh`、`deploy/package.sh`、`scripts/wait-ci.ts`、`scripts/release-node-pins.mjs` 或 `.github/workflows/release.yml`。回滚方案：直接回退本批提交至 `v0.207.0`，不影响已发布包与生产服务。

## 退化原因（实测）

- **分支手动 CI 从 ~55s 飙升至 285s–314s**：`bcf93b25` 给 `inputs.signal_runtime_candidate` 设了非空默认 `'24.22.1'` 且 `runtime` 步骤未复用 `ci-systemd.mjs --base`，导致每次普通分支 `workflow_dispatch` 无条件跑满 2 组 8 轮×30s（262s–270s）的 `signal-runtime`；同时 `src/legs/executor.ts` 任意业务修改也会误触发主线 `signal-runtime`（如 `v0.205.0` 仅改 2 行耗 299s）。
- **常规主线 `push` 从 ~52s 翻倍至 115s–131s**：`230ca49a` 将 61s–72s 的 `test:web-browser` 串行拼在 `test (1)` 末尾。
- **第二梯队同步膨胀**：`watch` 涨至 68s–80s（`test-watch-systemd.sh` 后半升级回退占 ~41s）；`install (6)` 涨至 61s–79s（脚本 48s–62s，远超 25s 目标）；`scripts/test-durations.json` 停留在 12 月 1 日（294 项），缺失 100 个新增单测文件导致分片偏斜达 2.4–3 倍；`platform-systemd` 中 `downgrade`（220s–240s）与 `components`（201s–204s）构成长尾。
- **20 槽并发上限**：仓库 hosted runner 并发上限实测为 20 槽，超额并发直接引入数十秒排队。

## 做法

- **止血与 20 槽零排队编排**：
  - `inputs.signal_runtime_candidate` 默认值改为空字符串，决策逻辑抽离为 `scripts/ci-signal-plan.mjs`：复用 `ci-systemd.mjs --base`，仅在相关文件变动、`DEFAULT_LEG_BUDGETS.leaseTtlMs` 变动或无法严格解析为正整数字面量（fail-closed）、标签/主线/`install_full` 或显式指定候选版本时触发，且按需才执行 `git fetch --unshallow --tags --force`。不削弱 `scripts/wait-ci.ts` 任何发布门禁条件。
  - 将 `web-browser` 从 `test (1)` 拆出为独立 2 分片（每片 `--test-concurrency=2`，`scripts/test-browser.mjs` 按耗时降序排布），仅实际生成基线的分片上传 `web-loading-baseline`（`overwrite: true`）。
  - `watch` 拆为 `fresh` 与 `upgrade` 两组并行；`install` 维持 8 组，将修复安装与 DEX 回滚从 `part 6` 移入 `part 5`，`part 6` 单独运行时将 7 轮吊销循环拆为两套完全隔离的沙箱并行，`part 2..8` 夹具包用 `fast_gzip` 且按需构建 `$tmp/c`（无参 `all` 保持原逐行顺序）。
  - `check` 接入 `tsc --incremental` 主线缓存，3 项专项离线核验改为并行。
  - `platform-systemd` 从 7 组拆为 9 组（从 `components` 拆出 `dex-keys`，从 `downgrade` 拆出 `dex-handoff`）。
  - 常规并发严格控制在 20 槽内：第一波 `check(1) + lint(1) + platform-plan(1) + watch(2) + install(8) = 13`，`platform-plan` 结束后第二波启动 `web-browser(2) + test(6)`，峰值恰好 20 槽。
- **恶化及时发现与自动优化闭环**：
  - `scripts/test-timing-reporter.mjs` 利用 Node 24 双 reporter 零额外开销采集每个单测与浏览器文件真实耗时；`platform-plan` 单次恢复主线动态缓存并冻结为本次运行的不可变快照产物（`snapshot_artifact`，兼容 `--failed` 与全量重跑），避免分片间缓存竞态漏测。
  - 新增异步工作流 `.github/workflows/ci-perf-guard.yml`（`on: workflow_run`，对 `ci.yml` 与 `release.yml` 增加 0s 墙钟）：主线成功推送后用 EWMA（$\alpha=0.3$）平滑实测耗时写回 `ci-test-durations-v1-*` 缓存并上传 `ci-test-durations-live` 产物；每轮按硬性预算与近 10 次主线常规中位数基线自动审计输出 Summary，超告警线或连续 2 次预警时自动创建/更新唯一 `ci-perf` 追踪 Issue（并支持可选飞书 Webhook），连续 3 次达标自动关闭。
  - 本地提供 `node scripts/ci-perf-audit.mjs --sync-durations` 从最新未过期主线产物一键同步静态表；新增 `test/ci-signal-plan.test.ts` 与 `test/ci-workflow-guard.test.ts` 在每次 `pnpm test` 静态拦住已知反模式与静态耗时表过度漂移（缺失率 `<= 15%`、过期项为 0）。
  - `scripts/test-durations.json` 已换为 Ubuntu runner 实测的 405 项（396 单测 + 9 浏览器测试）。

## 实测对比（Ubuntu 24.04 CI）

- 改动前常规主线 `push`：[47874755114](https://github.com/hxx344/trading-platform/actions/runs/47874755114)（115s，瓶颈 `test (1)` 111s、`watch` 74s、`install (6)` 63s）。
- 改动前分支 `workflow_dispatch`：[47873449846](https://github.com/hxx344/trading-platform/actions/runs/47873449846)（314s，瓶颈 `signal-runtime` 266s、`platform-systemd (downgrade)` 222s）。
- 改动后分支全套验收：[47888442632](https://github.com/hxx344/trading-platform/actions/runs/47888442632)（`c2ded36b`，32/32 通过）：
  - `install (1..8)` 脚本全部 15s–33s（`install (6)` 从 49s–62s 降至 30s，`install (5)` 19s）；
  - `watch (fresh)` 31s（脚本 18s），`watch (upgrade)` 51s（脚本 35s）；
  - `check` 42s（冷缓存 `tsc` 29s + 并行 3 项专项核验 2s）；
  - `web-browser (1..2)` 各 44s–45s，`web-loading-baseline.json` 实核 `dirty=false`；
  - `test (1..6)` `npm test` 29s–46s（合并主线后将由 EWMA 动态缓存进一步拉平）；
  - 9 组 `platform-systemd` 全部 92s–154s（最慢组较改动前下降 ~80s）；
  - `lint`（含 ShellCheck）与 2 组 `signal-runtime` 全部通过。
- 改动后全量顺序安装验收：[47889503221](https://github.com/hxx344/trading-platform/actions/runs/47889503221)（`c2ded36b`，`-f install_full=true`，全部通过，含 `install (all)`）。

## 独立只读审查记录

- **一轮审查（`2657a32b..8c186cf4`）**：发现 1 项 P0（`ci-perf-guard.yml` `meta` 步骤 `${{ }}` 插值命令注入）、6 项 P1（分片各自模糊恢复缓存导致并发/`--failed` 重跑漏测、`extractLeaseTtlMs` 可被注释/展开绕过、`.ci-cache/` 污染工作区导致基线恒 `dirty: true`、手动审计主线重发告警、连续达标后飞书恢复通知无限刷屏、`--sync-durations` 在分支运行后失败）及 5 项 P2、4 项 P3。已在 `209400d1` 全部修复。
- **二轮复核（`8c186cf4..209400d1`）**：确认一轮 P0 与 P1-2~P1-6 及全部 P2/P3 已关闭，同时捕获 4 项新增 P1（`ci.yml` 与 `ci-perf-guard.yml` 缓存 `path` 文件名不一致导致永远 miss、`rev_sandbox` 缺 `$TP_DEX_CONF_DIR` 及未重写 `unit.service`/`.deployment` 路径、ShellCheck SC2295/SC2030/SC2031、重跑产物名缺少 attempt/`overwrite: true` 导致 409）与 3 项 P2（`web-browser` 失败时丢失基线上传、冷启动空 `--live-file` 伪漂移、POSIX `file:///` 路径拼接）。已在 `c2ded36b` 全部修复。
- **三轮聚焦复核（`209400d1..c2ded36b`）**：全部 4 项 P1 与 3 项 P2 彻底关闭，**P0=0 / P1=0 / P2=0**，通过。

## 已运行

- 本机 Windows 原生：`pnpm check`、`pnpm build:web`、`node --test test/wait-ci.test.ts test/ci-systemd.test.ts test/ci-signal-plan.test.ts test/ci-workflow-guard.test.ts`（21/21 通过）、`BROWSER_SHARD=1/2` 与 `2/2` 的 `pnpm test:web-browser`（15+15=30/30 通过）、Git Bash `bash -n` 校验 4 个部署脚本通过。
- Ubuntu GitHub Actions 分支 CI：[47881986622](https://github.com/hxx344/trading-platform/actions/runs/47881986622)（`measure_durations=true`，产出 396 项实测表）、[47888442632](https://github.com/hxx344/trading-platform/actions/runs/47888442632)（32/32 全绿）、[47889503221](https://github.com/hxx344/trading-platform/actions/runs/47889503221)（`install_full=true` 全绿）。

## 未运行（合入主线后即刻实测）

- `ci-perf-guard.yml` 的 `workflow_run` 真实触发与动态缓存写入（GitHub Actions 仅对默认分支 `main` 上的 `workflow_run` 生效，将在合入 `main` 后的首次主线运行中实时核实）。
- 纯业务/文档分支上的 `workflow_dispatch` 自动跳过 `platform-systemd` 与 `signal-runtime`（本批分支修改了 `ci.yml` 故全量执行，跳过逻辑已由 `test/ci-signal-plan.test.ts` 与 `test/ci-systemd.test.ts` 覆盖）。
