# Wave 1：自动化灾备备份与恢复演练

2026-12-18，R3。最终发布回滚基线：`v0.308.0`（变基对齐最新 `origin/main` `bbd38340`；首次集成基线为 `v0.307.1` / `c0fd899f`，原研发分叉基线为 `v0.306.0` / `4541b008`）。本批默认不自动启用备份定时器，兼容既有部署；回滚可通过 `sudo bash install.sh --version v0.308.0` 自动撤下托管备份定时单元并保留已有历史归档，或单独执行 `--disable-backup` 停用。详见 [docs/backup.md](../backup.md)。

## 范围与方法

- 独立只读审查：由 `verifier-ops` 按 `docs/code-review.md` D1–D7 及 `LESSONS.md`（L063、L201、L207、L211）对研发分支 `swarm-ops-backup-7e243c13` 进行两轮审查——首轮审查 `4541b008..fc80456d`（`R1_SHA=fc80456d`），增量复审 `fc80456d..9a543756`（`FIX1_SHA=9a543756`）。
- 主工作树合入：在 `52a7a427` 上无冲突 cherry-pick 至 `aaee42a8`（首版）与 `0cb62ac1`（R3 修复），随后按审查建议在 `40f6ab66` 于 `.github/workflows/ci.yml` 的 `install` 作业末尾单次挂载 `bash deploy/test-backup.sh`（条件 `matrix.part == '8' || matrix.part == 'all'`，位于 `setup` 构建 `lighter-signer.wasm` 与 `npm run build:web` 之后，不新增 CI 并发槽位，且不计入 `test-install.sh` 分组耗时阈值）。
- 实际改动文件（`git diff --name-only 52a7a427..40f6ab66`，共 11 个，零触碰 `src/`、`web/`、`tools/`、`docs/{plan,live-results,frontend}.md`、`package.json`）：
  - `ops-backup`（10 文件）：`deploy/backup.sh`（100755）、`deploy/restore.sh`（100755）、`deploy/test-backup.sh`（100755）、`deploy/install.sh`、`deploy/package.sh`、`deploy/test-install.sh`、`deploy/trading-platform-backup.service`、`deploy/trading-platform-backup.timer`、`docs/backup.md`、`test/backup.test.ts`（`scripts/test.ts` 通过 `UNIT_PATTERNS` 自动发现）
  - CI 接线（1 文件）：`.github/workflows/ci.yml`

## 首审发现与增量闭环（#17 -> #23 -> #24）

| 等级与编号 | 触发与影响 | 修复与失败路径验证（`fc80456d..9a543756` / `0cb62ac1`） |
| --- | --- | --- |
| P0-1 | `deploy/restore.sh` 存在 L201 缺陷：root 按路径对服务可写目录执行 `install`/`mktemp`/`cp`/`chmod` 存在符号链接 TOCTOU 窗口 | 移除全部 root 路径式读写，改为 `run_py_as_owner`（`setpriv`/`runuser`）+ `dir_fd`、`O_NOFOLLOW`、`O_CREAT\|O_EXCL`、`fchmod(0600)`、`fchown`、`fsync`、`os.replace(dir_fd)` 5 个原子子命令；`test/backup.test.ts` 与 `deploy/test-backup.sh` 覆盖植入符号链接拒绝 |
| P0-2 | `deploy/backup.sh` 遗漏 CrossEx 写库失败闭锁标记 `crossex-koru-<sha256>.hold`（违反 L063 保留未决状态） | `data` 分组纳入 `*.hold` 并在 `restore.sh` 完整还原；单测与脚本覆盖 0 字节 `.hold` 备份→演练→恢复闭环 |
| P1-1 | `trading-platform-backup.service` 开启 `ProtectHome=yes`，但文档要求 `/root/.ssh/known_hosts` 且 `rsync` 未传 `UserKnownHostsFile`/`BatchMode`/`StrictHostKeyChecking` | 新增白名单 `TP_BACKUP_RSYNC_KNOWN_HOSTS`（默认 `/etc/trading-platform-backup/known_hosts`）并做 `check_trusted_root_file` 校验，SSH 路径统一强制安全参数；同步更新 `docs/backup.md` §4.2 与单测 |
| P1-2 | `restore.sh` `PLATFORM_UNITS` 与指南遗漏正在执行的 `import.service`、`update.service` 与 `crowdsec.{timer,service}` | 三处（`PLATFORM_UNITS`、`print_guide`、`docs/backup.md`）统一补齐全部 12 单元（`.timer`/`.path` 先于 `.service`）并由静态单测锁定 |
| P1-3 | `deploy/install.sh` 存在三处边界：组合升级覆写 `keep_installed`、回滚分支带本次备份变更意图污染原部署、常规升级未从已装单元保留自定义 `BACKUP_CONF_DIR` | `keep_installed` 改为单调降级；`reconcile_backup` 增加 `rollback` 模式清零本次变更意图；对称通过 `installed_unit_path --optional-config /backup.conf` 保留自定义配置目录；6 组标志组合 + 回滚/升级单测通过 |
| P1-4 | 非 root `config.json` 自定义 `secretsFile` 指向 `CONF_DIR` 内 root 属主文件时可被收编备份并按 `service` 恢复 | `scan-group` 与 `stream-file` 按 `cfg_uid` 强制属主一致（非 root `config.json` 拒收 root 文件），单测覆盖拒绝与放行路径 |
| P2 组合 | 归档临时目录未尊重 `TP_BACKUP_WORK_TMPDIR`、缺空间预检；`restore.sh` L207 清理漏 `access-url` 且 `usage()` 多印一行 | 统一支持 `WORK_TMPDIR` + 打包前 `ensure_free_space` + 服务用户不可写回退；`EXCLUDED_REVOCABLE` 补全 4 项（含 `access-url`）并修正 `usage()` 为 `2,31p` |

增量复审确认 P0=0、P1=0、P2=0。残余非阻塞 P3 观察：`run_py_as_owner` 在 `pipe` 模式下经 `python3 -c` 传递嵌入式脚本（整文件 `restore.sh` 约 57 KiB，远低于 Linux 128 KiB `MAX_ARG_STRLEN` 且不含任何密钥）。

## 已运行

- **独立审查复验（`swarm-ops-backup-7e243c13` / `9a543756`）**：
  - `pnpm check`：0 报错。
  - 跨库 `lint:ts`：0 违规。
  - `node --test --test-reporter=dot test/backup.test.ts test/ci-workflow-guard.test.ts test/var-cooldown-handoff.test.ts`：21/21 通过（含 `deploy/*.sh` `bash -n` 语法检查、并发 WAL 写锁在线快照与 L201/L063/P1 失败路径测试）。
  - `git diff --check` 无异常，新增脚本权限 `100755` 且全部 `deploy/*` 为 LF。
- **主工作树合入与 CI 接线后复验（`52a7a427..40f6ab66`）**：
  - `pnpm check`：0 报错（退出码 0）。
  - `pnpm run lint:ts`：通过（生产文件 1112 个、测试文件 502 个，0 违规，`as unknown as` 114/114，遗留 `any` 2/2，耗时 3142 ms）。
  - `node --test --test-reporter=dot test/backup.test.ts test/ci-workflow-guard.test.ts test/var-cooldown-handoff.test.ts test/lint-ts.test.ts`：28/28 通过（退出码 0）。

## 未运行

- Linux `systemd` 真实激活、`shellcheck deploy/*.sh` 与 `bash deploy/test-backup.sh` 端到端执行（本地 Windows PowerShell 5.1 禁 WSL，待主线推送后由 Linux CI 的 `lint`、`install (8)` 与 `platform-systemd` 验收）。
