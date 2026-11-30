# CI 提速到一分钟以内：安装测试八部分、测试八分片、分支手动运行按差异跳过 systemd 验收

2026-12-01，R2。范围为 `d22474b..HEAD` 的 `.github/workflows/ci.yml`、`scripts/ci-systemd.mjs`、`test/ci-systemd.test.ts`、`deploy/test-install.sh`、`scripts/test.ts`、`scripts/test-durations.json`、`AGENTS.md`、`.claude/skills/release/SKILL.md` 与 `docs/dexspread.md`、`docs/module-import.md`、`docs/mev.md` 里的部分号。只影响 CI，生产安装器、`deploy/package.sh` 和服务进程不变。可将这批文件回退至 v0.138.0。

## 慢在哪里

- 主线推送（复用已通过的 systemd 验收时）最近 7 次为 62 到 80 秒，[v0.137.1](https://github.com/hxx344/trading-platform/actions/runs/46514744884) 为 79 秒。最长的是安装测试：`install (1)` 75 秒、`install (2)` 61 秒。每个任务有 20 到 25 秒的固定开销（排队、检出、装 Node 与 pnpm、恢复缓存），所以单个任务自身的测试要压到 30 秒以内。
- 测试耗时表只有 214 项，缺 80 个测试文件，六个分片不均。
- 分支上的手动运行始终跑七组真实 systemd 验收，约 3.5 分钟，最长一组 `components` 约 195 秒。只改文档或测试的分支也要等这么久。

## 做法

- 安装测试由三部分拆为八部分：1 打包与页面助手启用，2 从工作台导入配对、账户及失败恢复，3 巡检心跳，4 目录保护、环境投影与 DEX 场所账户，5 升级与密钥文件接管，6 修复安装、DEX 账户回滚、登录密码与监听地址，7 导入行情监控、资产账本与 Ondo，8 MEV。不带参数时顺序与原来逐行相同。单独运行需要前面部分留下的状态时自己做前置：第 6 部分补建场所账户文件，第 7 部分先导入配对与原油账户并核对已写入；前置失败时打印命令与安装器输出后结束。
- 由修改过的源码副本打出的夹具包（第 2、3、4 个）改用 `gzip -1`，并断言恰好替换一处；第一个包仍用生产的 `package.sh`。
- 测试由六个分片改为八个，耗时表换成 runner 重测的 294 项。
- 分支上的手动运行改为按相对默认分支的差异判断是否跑七组：`ci-systemd.mjs --base` 用 compare 接口取合并基点，交给 `platform-plan` 原有的路径表。勾选 `install_full`、在标签或默认分支上运行、没有令牌、接口失败时都照旧全跑。跳过时摘要写明原因。主线推送的复用规则、`scripts/wait-ci.ts` 与发布工作流不变。
- `platform-plan` 的路径表加上 `src/dex`。这是 [2026-11-27 的记录](2026-11-27-ci-systemd-reuse.md) 里登记的缺口；手动运行现在也按路径表判断，不补的话只改 DEX 服务进程的分支不再经过真实 systemd。

## 实测

除真实 systemd 验收外，最晚结束的任务距运行创建的秒数：

| 运行 | 最晚结束的任务 | 秒 |
| --- | --- | --- |
| 改动前 [主线 v0.137.1](https://github.com/hxx344/trading-platform/actions/runs/46514744884) | `install (1)` | 79 |
| [65819cb](https://github.com/hxx344/trading-platform/actions/runs/46518994431) | `install (7)` | 46 |
| [0e998a6](https://github.com/hxx344/trading-platform/actions/runs/46520816221) | `install (2)` | 48 |
| [e0aee0d](https://github.com/hxx344/trading-platform/actions/runs/46521629375) | `test (5)` | 48 |

三次运行里安装测试八部分在 30 到 48 秒结束，测试八分片在 32 到 48 秒结束，`check`、`lint`、`watch` 在 17 到 40 秒结束。这三次都改了 `ci.yml`，所以七组 systemd 实际执行，整轮 210 到 228 秒，与改动前的手动运行相同；七组本身不在本批范围内。

## 独立审查

一轮（`d22474b..65819cb`）：无 P0、P1。全量运行与改动前逐行对应（各 162 个检查），跳过判定的各种异常都回退到全跑，主线复用与发布门禁没有被削弱。

- P2：第 7 部分单独运行的前置只导入了原油账户，没有配对，与注释和第 2 部分留下的配置不符。已改为先导入配对再导入原油账户，并核对两者都已写入。
- P2：`docs/dexspread.md` 仍把 `varLighter` 开关的检查写在第 1 部分。已改。
- P3：前置步骤失败时没有诊断输出。已加 `prepare`，`fast_gzip` 不匹配时说明原因。
- P3：第 6 部分前置硬编码 DEX 账户常量。已提到公共段，第 4、6 部分共用。
- 待核实：按差异跳过的路径没有在真实 runner 上走过，见《未运行》。

修正后的 [0e998a6](https://github.com/hxx344/trading-platform/actions/runs/46520816221) 上 `lint` 因 SC2015 失败（`A && B || C`），其余任务通过；改写为 `if` 后 [e0aee0d](https://github.com/hxx344/trading-platform/actions/runs/46521629375) 全部通过。

登记：

- 任务的固定开销偶尔偏长（装 Node 与 pnpm 的步骤见过 18 秒），那时最慢的任务会接近 60 秒。安装测试第 2、7 部分自身约 20 到 28 秒，是最长的两个，可再把 Ondo 或失败恢复拆出。
- 改到部署路径的运行仍由 `platform-systemd (components)` 决定，约 3.5 分钟。

## 已运行

- `node --test test/ci-systemd.test.ts`（Windows 原生，1 通过）；`pnpm check`；Git for Windows Bash 对 `deploy/test-install.sh` 的语法检查。
- 分支 CI，含安装测试八部分、测试八分片与七组真实 systemd 验收：[7eaccc0](https://github.com/hxx344/trading-platform/actions/runs/46518115889)（含耗时重测）、[65819cb](https://github.com/hxx344/trading-platform/actions/runs/46518994431)、[e0aee0d](https://github.com/hxx344/trading-platform/actions/runs/46521629375) 全部通过。

## 未运行

- 分支手动运行因差异未涉及部署路径而跳过七组：本批的每次手动运行都改了 `ci.yml`，实际都执行了七组。跳过判定只有 `test/ci-systemd.test.ts` 里的用例覆盖。合入后在只改文档或测试的分支上手动运行一次，确认 `platform-plan` 摘要出现「跳过真实 systemd 验收」。
- 主线推送在一分钟内结束：要到本批推上主线才第一次发生，依据是上表中除 systemd 外的任务用时。
- 不带参数的完整顺序运行（`all`）没有在 runner 上跑，依据是拆分只插入了分组边界和仅在单独运行时生效的前置。
- `pnpm test` 全套没有在本机跑，以分支 CI 为准。
