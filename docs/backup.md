# 自动化灾备备份与恢复演练

## L063 争议标记纳管、受控恢复增量隔离、维护锁互斥与重启用宽限期（R3）

2026-12-27，R3（高风险灾备恢复完整性、凭据隔离与特权维护锁边界）。回滚基线版本为 `v0.392.1`（同时完全兼容回滚至 `v0.391.2`）。

### R3 变更前对齐（四项）

#### 1. 用户可见行为

- **纳管数据目录环境标记与 CAP 争议失效标记（L063）**：
  - `deploy/backup.sh` 与 `deploy/restore.sh` 基于 `dir_fd + O_NOFOLLOW` 白名单新增纳管 `<DATA_DIR>/environment`（实盘/模拟环境永久绑定标记）与 `<DATA_DIR>/asset.sqlite.cap-disputed-<64位小写hex>/*`（资产账本跨连接争议失效标记目录）。
  - `restore.sh` 的 `--dry-run`、`--drill`、`--apply` 及恢复前 `pre-restore-*` 现场保底备份全部完整校验、保留并还原上述标记，防止旧账本快照恢复后丢失 `cap-yt` fail-closed 争议围栏或环境绑定标记。
- **受控恢复（`restore.sh --apply`）增量受管文件安全移出**：
  - `restore.sh --apply` 在完成 `pre-restore-<时间戳>`（`0700 root:root`）保底备份后，扫描 `conf`、`dex-conf`、`data`、`dex-state`、`market-state` 五类目标目录中符合受管模式但不在目标归档 `manifest.json` 内的增量秘密/状态文件（如备份点之后新增的 `totp.json`、`keys.env`、`*-account.json`、新模块 `*.sqlite` 及其 `-wal/-shm/-journal` 旁路、新增 `asset.sqlite.cap-disputed-*` 标记等），确认其已完整落盘校验至 `pre-restore-*` 保底目录后从目标生产目录移出（绝不直接销毁删除），消除跨时间线混合状态与意外 2FA 锁死风险；非受管示例文件（如 `*.example.json`）保持不动。
- **跨进程维护锁互斥（`.install.lock` 与 `.backup.lock`）**：
  - `deploy/backup.sh` 与 `deploy/restore.sh --apply` 统一以非阻塞 `flock -n` 协调 `$APP_DIR/.install.lock` 与 `.backup.lock`。当 `install.sh` 或 `import-helper` 持 `.install.lock` 原子双写配置（`writeBoth` 短暂硬链接 `st_nlink === 2`）或另一备份/恢复正在运行时，立即拒绝并给出清晰锁冲突提示，不采样未落定候选文件。
- **重新启用自动备份首周期宽限**：
  - `src/service/backup-health.ts` 在 `schedule.json` 处于已启用且 `enabledAtMs !== null` 时，本地备份、异地同步、恢复演练的超期起算点均取 `Math.max(lastSuccessAtMs, enabledAtMs)`；早于 `enabledAtMs` 的历史失败记录在启用后的首个周期窗口内显示为「等待启用后首轮运行」（`unknown`），不再在执行 `install.sh --enable-backup` 后 15 秒内因历史旧 `status.json` 误报三条飞书故障告警。启用后发生的新失败或超出首周期仍未成功运行则照常告警。

#### 2. 影响面与待改文件

- **待改文件**：
  - `deploy/backup.sh`（保持 LF）：`TP_BACKUP_PY` 基于 `dir_fd + O_NOFOLLOW` 纳管 `<DATA_DIR>/environment` 与 `^asset\.sqlite\.cap-disputed-[0-9a-f]{64}$` 下的标记文件，`classify_state_file` 将 `totp.json` 归为 `secret`；增加 `$APP_DIR/.install.lock` 非阻塞互斥校验（只读描述符加锁以兼容 systemd `ProtectSystem=strict` 只读挂载）。
  - `deploy/restore.sh`（保持 LF）：`TP_RESTORE_PY` 校验、演练、现场保底快照与原子安装同步支持 `data/environment` 及 `^asset\.sqlite\.cap-disputed-[0-9a-f]{64}$`；`--apply` 增加 `.install.lock` / `.backup.lock` 非阻塞互斥，以及两阶段（先保底落盘核验 SHA-256、再降权 `dir_fd + O_NOFOLLOW` 移除）增量受管文件移出逻辑。
  - `src/service/backup-health.ts`：`evaluateBackupHealth` 在 `enabledAtMs !== null` 时对本地/异地/演练三阶段应用 `Math.max(lastSuccessAtMs, enabledAtMs)` 超期起算点与启用前旧失败首周期等待态。
  - `test/backup.test.ts`：补充停用 5 天后重启用不误报、`asset.sqlite.cap-disputed-*` 与 `data/environment` 闭环纳管、`restore --apply` 移出增量受管文件至保底目录（含保底失败不删生产文件）、`.install.lock` / `.backup.lock` 锁冲突拒绝等失败场景单测。
  - `docs/backup.md`：记录本 R3 四要素与更新备份范围说明。

#### 3. 失败路径与回滚（基线 `v0.392.1`，兼容 `v0.391.2`）

- **维护锁冲突**：任一进程持有 `.install.lock` 或 `.backup.lock` 时，`backup.sh` 与 `restore.sh --apply` 非阻塞立即失败退出并打印锁冲突路径；`backup.sh` 锁冲突退出时不篡改已有归档与 `status.json` 的最近成功记录，`restore.sh --apply` 在触碰任何服务或生产文件前中止。
- **争议目录或增量文件异常**：若 `asset.sqlite.cap-disputed-*` 或待移出增量路径存在符号链接、多硬链接、陌生 UID 或非普通文件，`dir_fd + O_NOFOLLOW` 立即拒绝；若保底目录磁盘满或摘要不匹配，两阶段移出在第一阶段中止，生产目录原文件零删除。
- **重启用后首轮仍失败或超期**：若重启用后执行的新一轮备份/同步/演练失败（`lastAttemptAtMs >= enabledAtMs`），立即触发告警；若超过首周期（`36h` / `35d`）仍无启用后成功记录，按新启用世代生成独立事件 ID 正常告警，不被 7 天去重表静默吞没。
- **回滚至 `v0.392.1`（或 `v0.391.2`）**：
  - 执行 `sudo bash /opt/trading-platform/current/deploy/install.sh --version v0.392.1`（或 `v0.391.2`）即可无损回滚。
  - 本次改动不修改 `config.json`、`secrets.json`、`status.json`（仍为 `schemaVersion: 1`）、`schedule.json` 或任何 SQLite 表结构，也不改动 `.install.lock` 既有锁协议，回滚后旧版本可直接运行。

#### 4. 范围外事项（单独登记）

- **不修改 `deploy/install.sh`、`deploy/trading-platform-backup.service` 或 `deploy/test-backup.sh`**。
- **不自动删除 `pre-restore-*` 保底目录中的任何历史或移出文件**（统一由管理员核对后人工清理）。
- **不改变 `status.json` / `schedule.json` 字段结构或默认超期阈值（`36h` / `35d`）**。

---

## 脱敏状态文件与执行面只读告警通知（R3，#258）

2026-12-25，R3（高风险权限边界、root 只读交接与部署单元变更）。回滚基线版本为 `v0.382.0`。

### R3 变更前对齐（四项）

#### 1. 用户可见行为

- **三阶段最小脱敏状态落盘**：
  - `deploy/backup.sh` 在本地备份完成（成功或失败）及异地同步完成（成功或失败）两阶段，原子更新 root 专属只读交接目录 `@APP_DIR@/backup-status/status.json`（目录 `0755 root:root`，文件 `0644 root:root`）中的 `local` 与 `remote` 段落。
  - `deploy/restore.sh` 在 `--dry-run` 与 `--drill` 演练模式结束（成功或失败）后，原子更新同一状态文件中的 `drill` 段落（`--apply` 与 `--guide` 不改写演练段落）。
  - 状态文件仅含最小脱敏元数据：`schemaVersion`、`updatedAt` 及各阶段的 `lastAttemptAt`、`lastSuccessAt`、`firstSuccessAt`（仅 `local`）、`ok`、`exitCode`、`version`、`backupId`、`lastSuccessBackupId`、`entryCount` / `sqliteCount`、`mode`、`enabled` 及固定白名单枚举错误码 `reason`。**严禁写入任何目录路径、远端 URL、bucket/主机名、归档内容或凭据**。
- **执行面只读巡检与飞书告警**：
  - 交易执行服务（`trading-platform`）通过 `src/service/backup-health.ts` 与 `src/service/health-watch.ts` 以严格只读方式定期解析 `@APP_DIR@/backup-status/status.json` 与 `@APP_DIR@/backup-status/schedule.json`（支持 `TP_BACKUP_STATUS_FILE` 环境变量或 `--backup-status-file` 覆盖便于离线验证），绝不写入任何备份状态文件。
  - 明确区分「未启用（`disabled`）」「已启用待首次运行（`unknown`）」「正常（`ok`）」「异地或演练告警（`warn`）」「状态缺失/损坏或本地备份失败/超期（`error`）」。未启用备份的环境默认静默，零误报。
  - 默认超期阈值：本地备份 `36h`（可通过 `TP_BACKUP_LOCAL_STALE_HOURS` 覆盖）、已启用异地同步 `36h`（`TP_BACKUP_REMOTE_STALE_HOURS`）、恢复演练 `35d`（`TP_BACKUP_DRILL_STALE_DAYS`）。
  - 告警走既有 `createIncidents` + 飞书持久队列（`notify.sqlite`，类别沿用 `health-outage` / `health-recovery`）：
    - 本地备份失败或超期发一次告警（`【本地备份异常】`），恢复成功后再发一次恢复通知；
    - 异地同步失败或超期发一次告警（`【异地备份同步异常】`），明确注明本地备份已成功保留及安全归档 ID，不误报为本地备份不存在；
    - 恢复演练失败或超期发一次告警（`【灾备演练异常】`），提示人工执行 `restore.sh --dry-run` / `--drill`，绝不自动执行恢复；
    - 已启用备份但状态文件缺失超窗或损坏/权限异常发一次告警（`【备份状态异常】`）。
    - 每起异常按阶段与最近成功时点生成稳定事件 ID，通过 `notify.sqlite` 的 `once` 表跨进程重启去重，重启不刷屏且恢复后仍正常发出恢复通知。

#### 2. 影响面与待改文件

- **待改 / 新增文件**：
  - `deploy/backup.sh`：新增 root 专属只读交接目录安全校验与 `update-status` 原子写入逻辑（同目录 `O_CREAT|O_EXCL|O_NOFOLLOW` 临时文件 + `fchmod 0644` + `fsync` + `os.replace` + 目录 `fsync`，配 `.status.lock` 互斥锁），分别在本地备份与异地同步阶段更新 `local`/`remote`，失败绝不刷新 `lastSuccessAt`。
  - `deploy/restore.sh`：在 `--dry-run` / `--drill` 模式下原子更新 `drill` 段落，同样严守不刷新 `lastSuccessAt` 与不改退出码不变量。
  - `deploy/trading-platform-backup.service`：仅在 `ReadWritePaths` 增列 `-@APP_DIR@/backup-status`，不放宽 `PrivateNetwork=yes`、`RestrictAddressFamilies=AF_UNIX`、`UMask=0077`、`ProtectSystem=strict` 或 `CapabilityBoundingSet`。
  - `deploy/install.sh`：部署与升级时创建并收紧 `@APP_DIR@/backup-status` 为 `0755 root:root`（拒绝符号链接），并在 `reconcile_backup` 中幂等维护只读调度标记 `schedule.json`（`0644 root:root`），`--disable-backup` 或降级撤单时标记 `enabled: false` 并保留历史状态与归档。
  - `src/service/backup-health.ts`（新增）：只读解析与强校验状态文件/调度标记（`O_NOFOLLOW|O_NONBLOCK`、16 KiB 上限、单链接、非组/他人可写、Linux 生产校验 `uid === 0`、全字段正则/枚举校验、零原始敏感内容回显）及三阶段健康评估。
  - `src/service/health-watch.ts`：扩展 `createIncidents` 支持稳定 `eventId` 与持久化去重回调 `notifyKeyed`，接入 `checkBackup()` 到 `tick()`、`view()` 与 `connections()`。
  - `src/service/main.ts`：接入持久化去重通知桥（`alerts.notifier.enqueue`/`notifyOnce`）与可选 `--backup-status-file` 参数。
  - `test/backup.test.ts`、`test/health-watch.test.ts`（新增）：覆盖脚本与状态契约单测、失败路径测试、重启去重、恢复去重与脱敏零泄露断言。
  - `docs/backup.md`：R3 变更前对齐与实施后回填。
- **安全边界（L201 / L211）**：
  - 严禁把状态文件写入服务账户可写的 `DATA_DIR`、`DEX_STATE`、`MARKET_STATE`、`IMPORT_DIR` 或 `UPDATE_DIR`；脚本写入前强制校验目标目录归属、非符号链接、非组/他人可写及目录不重叠。
  - 绝不经环境变量或命令行传递任何凭据或远端密钥，状态文件仅使用固定白名单枚举错误码。

#### 3. 失败路径与回滚（基线 `v0.382.0`）

- **状态文件写入失败**：目录缺失、权限不符、遇符号链接或磁盘满时，仅向标准错误打印脱敏警告，**绝不改变 `backup.sh` / `restore.sh` 原有成功/失败判定、退出码（如异地失败仍返回 `3`）或删除任何已有备份归档**。
- **本地/远端/演练失败**：失败绝不覆盖或刷新对应阶段的 `lastSuccessAt` 与 `lastSuccessBackupId`，且不覆盖其他阶段状态。
- **状态文件缺失或损坏**：`backup-health.ts` 拒绝符号链接、超限文件、畸形 JSON 或非法字段值；解析异常永不抛出到 `health-watch` 主循环，也不影响交易执行、`/api/ready` 或其他依赖巡检。
- **通知队列暂不可用**：`notify.sqlite` 写入失败时，`createIncidents` 保留未发送状态并在下一轮自动重试，恢复通知只针对已入队告警发出。
- **回滚至 `v0.382.0`**：
  - 执行 `sudo bash /opt/trading-platform/current/deploy/install.sh --version v0.382.0` 即可无损回滚。
  - `v0.382.0` 的安装器会按旧模板重新渲染 `trading-platform-backup.service`（不依赖 `backup-status`），旧版执行服务忽略 `@APP_DIR@/backup-status/` 目录与 `notify.sqlite` 中既有 `once` 记录，无需修改配置或数据库结构，已有备份归档与 `backup.conf` 完整保留。

#### 4. 范围外事项（单独登记）

- **不提供 Web 页面手动触发备份、归档下载或状态文件写入入口**（沿用 1.4 节安全边界）。
- **不自动触发停服或生产恢复**（演练告警仅提示维护者人工核验）。
- **不新增 `config.json` 字段或 Web 告警配置页面改动**（阈值提供开箱即用默认值与环境变量覆盖，复用既有 `health-outage` / `health-recovery` 飞书告警开关与 `dependency-history` 时间线）。
- **不修改 `deploy/bootstrap.sh`、`.github/workflows/ci.yml`、`scripts/test.ts`、`package.json` 或 `web/`**。

### 实际实现与状态契约（已回填）

- **只读交接目录与文件**：
  - 目录：`@APP_DIR@/backup-status`（默认 `/opt/trading-platform/backup-status`，`0755 root:root`），由 `deploy/install.sh` 在部署/升级阶段与 `reconcile_backup` 中创建并收紧权限（拒绝符号链接与异常属主）。
  - 调度标记：`@APP_DIR@/backup-status/schedule.json`（`0644 root:root`），由 `deploy/install.sh` 的 `write_backup_schedule_state` 原子写入：`{"schemaVersion":1,"enabled":true,"enabledAt":"..."}` 或 `{"schemaVersion":1,"enabled":false,"disabledAt":"..."}`（同值幂等，重复 `--enable-backup` 无变化，停用后停止超期告警并保留历史 `status.json`）。
  - 状态文件：`@APP_DIR@/backup-status/status.json`（`0644 root:root`，上限 `16 KiB`），由 `deploy/backup.sh`（`TP_STATUS_PY`）与 `deploy/restore.sh`（`TP_RESTORE_STATUS_PY`）在 `.status.lock` 互斥保护下经同目录 `O_CREAT|O_EXCL|O_NOFOLLOW` 临时文件 + `fchmod 0644` + `fsync` + `os.replace` + 目录 `fsync` 原子更新；单次手工 `--no-remote` 运行不覆盖已配置的 `remote` 段落。
  - 状态字段严格白名单化：`schemaVersion`（`1`）、`updatedAt`、`local`（`lastAttemptAt`、`lastSuccessAt`、`firstSuccessAt`、`ok`、`exitCode`、`version`、`backupId`、`lastSuccessBackupId`、`entryCount`、`reason`）、`remote`（`enabled`、`mode`、`lastAttemptAt`、`lastSuccessAt`、`ok`、`exitCode`、`version`、`backupId`、`lastSuccessBackupId`、`reason`）、`drill`（`mode`、`lastAttemptAt`、`lastSuccessAt`、`ok`、`exitCode`、`version`、`backupId`、`lastSuccessBackupId`、`sqliteCount`、`reason`）；`reason` 仅允许固定 ASCII 枚举码，`backupId` 仅允许 `tp-backup-YYYYMMDDTHHMMSSZ`，`version` 仅取首个安全版本号 token，零路径/零远端 URL/零 bucket/零凭据。
- **执行面只读接入**：
  - `src/service/backup-health.ts`：默认在正式安装目录（`<APP_DIR>/releases/<pkg>`）自动定位 `<APP_DIR>/backup-status/status.json`，支持 `TP_BACKUP_STATUS_FILE` 环境变量或 `--backup-status-file` CLI 覆盖；读取采用 `lstat` + `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` + 16 KiB 上限 + 单链接/非组他人可写/Linux 生产 `uid === 0` 强校验；按阶段与 `lastSuccessAt`（及状态文件异常时的脱敏 `stat` 指纹与恢复世代）生成稳定事件 ID（`bk-<stage>-<8hex>`），未启用定时备份（无 `schedule.json`）的主机手工单次运行不触发 36h/35d 定时超期误报，`--disable-backup` 统一写 `enabled: false` 收敛。
  - `src/service/health-watch.ts` & `src/service/main.ts`：`createIncidents` 扩展 `eventId` 与 `notifyKeyed`，在 `main.ts` 中桥接至 `alerts.notifier.enqueue(..., { category: healthCategory(text), onceKey })`（无机器人时走 `notifyOnce`），实现跨进程重启不刷屏与恢复通知去重；告警标题分别为 `【备份状态异常】`、`【本地备份异常】`、`【异地备份同步异常】`、`【灾备演练异常】`（均归入 `health-outage` / P1 橙卡，恢复归入 `health-recovery` / P2 绿卡）。
- **验证与 Linux CI 待验项**：
  - Windows 原生已运行：`pnpm check`、`node --test test/backup.test.ts test/health-watch.test.ts test/observability.test.ts test/dependency-history.test.ts`（含 `bash -n` 静态语法检查、`TP_STATUS_PY`/`TP_RESTORE_STATUS_PY` 契约单测与真实 `notify.sqlite` + `dependency-history.sqlite` 重启去重测试）。
  - 待 Linux CI 验收：真实 Linux `deploy/test-backup.sh`、`deploy/test-install.sh`、systemd `ProtectSystem=strict` + `ReadWritePaths=-@APP_DIR@/backup-status` 沙箱实跑、root `0755`/`0644` 跨 UID 只读访问与 `shellcheck deploy/*.sh`。

---

## 重复时间戳与发布失败（R3，#260）

在 deploy/backup.sh 持有备份锁期间，指定 --stamp 已存在归档或摘要（包括悬空链接）时拒绝开始备份，自动命名继续避重。最终发布不覆盖已有目标，失败只清理本次成功发布的文件，跳过轮换和异地同步。deploy/test-backup.sh 在隔离目录验证重复时间戳、两步发布和目录同步失败及原归档恢复。不改变快照内容、权限、保留数量与恢复格式。回退 v0.358.0 后请避免手动复用时间戳。

2026-12-18，R3（高风险部署与凭据边界）。回滚基线版本为 `v0.306.0`。

本方案为单机部署的统一交易平台提供幂等、安全、支持 WAL 在线一致性的定时全量备份，以及隔离目录一键恢复演练和受控生产恢复流程。

## 1. R3 变更前对齐（四项）

### 1.1 用户可见行为

- **安装器按需启用与关闭**：`deploy/install.sh` 新增 `--enable-backup`（可选配合 `--backup-dir <目录>`、`--backup-keep <份数>`）与 `--disable-backup`。未显式启用且服务器上不存在托管备份单元时，常规升级与重装保持原行为不变，不自动创建备份目录或开启定时器；执行 `--disable-backup` 撤下托管单元后，已有归档与 `backup.conf` 保留，后续常规升级不会自动重新开启。
- **每日定时备份**：启用后安装 `trading-platform-backup.service` 与 `trading-platform-backup.timer`（默认每日 `03:15` 触发，附带最长 `30m` 随机抖动与 `Persistent=true`）。也可随时手工执行 `sudo bash /opt/trading-platform/current/deploy/backup.sh`。
- **备份产物**：在 `BACKUP_DIR`（默认 `/var/backups/trading-platform`，`0700 root:root`）原子生成 `tp-backup-YYYYMMDDTHHMMSSZ.tar.gz`（`0600`）及其外部校验文件 `tp-backup-YYYYMMDDTHHMMSSZ.tar.gz.sha256`（`0600`）。归档内含 `manifest.json`、`SHA256SUMS` 以及全部 SQLite 在线一致性快照、配置、密钥与策略状态文件。
- **本地轮换与可选异地同步**：新备份校验落盘后再按保留份数（默认 `14` 份）清理最旧的托管备份文件；可通过 `/etc/trading-platform-backup/backup.conf`（`0600 root:root`）可选开启 `rclone` 或 `rsync` 异地同步钩子（默认关闭 `off`）。
- **一键恢复演练与受控恢复**：`deploy/restore.sh` 提供：
  - `--dry-run <归档>`：校验外部与内部 SHA-256、归档结构与全部 SQLite 完整性（`PRAGMA integrity_check`），打印受控恢复步骤，不改动任何生产目录。
  - `--drill <隔离目录> <归档>`：完整校验后解压恢复到独立隔离目录（拒绝与生产目录重叠），逐库运行 `PRAGMA integrity_check` 并核对表数量，输出 `drill-report.json`（`0600`），不动生产目录。
  - `--apply <归档> --confirm-restore`：仅在确认全部平台服务已停止（或显式附带 `--stop-services`）且先完成现场恢复前快照（`pre-restore-YYYYMMDDTHHMMSSZ`）后，原子替换生产文件、清理陈旧 `-wal`/`-shm`/`-journal` 旁路文件并还原严格属主与权限（`0600`/`0700`/`0750`）。

### 1.2 影响面

- **新增文件**：
  - `deploy/backup.sh`：在线安全备份脚本（含嵌入式 Python `sqlite3.Connection.backup()` 快照引擎与 SHA-256 清单生成）。
  - `deploy/restore.sh`：校验、演练与受控恢复脚本（含嵌入式 Python 归档安全核验与 SQLite 完整性检验引擎）。
  - `deploy/trading-platform-backup.service`、`deploy/trading-platform-backup.timer`：带 systemd 安全加固的定时备份单元。
  - `deploy/test-backup.sh`：Linux 端到端验收脚本。
  - `test/backup.test.ts`：Windows 原生与 Linux 均可运行的单元测试（由 `scripts/test.ts` 的 `test/*.test.ts` 自动发现）。
  - `docs/backup.md`：本方案与运维手册。
- **改动文件**：
  - `deploy/package.sh`：将 `backup.sh`、`restore.sh`、`trading-platform-backup.service`、`trading-platform-backup.timer` 打入 `trading-platform.tar.gz` 的 `deploy/` 目录；顶层 `SHA256SUMS` 保持原有 5 个发布文件不变。
  - `deploy/install.sh`：新增 `--enable-backup`、`--disable-backup`、`--backup-dir`、`--backup-keep` 与 `reconcile_backup`；路径与目录冲突校验覆盖备份目录。
  - `deploy/test-install.sh`：`copy_source_tree` 同步复制上述 4 个新部署文件，并在第 1 部分校验它们已打入发布包，不破坏既有 8 组场景。
- **不触碰的范围**：不修改 `src/`、`web/`、`tools/`、业务 SQLite 表结构、交易执行状态机、`config.json` / `secrets.json` 格式或 HTTP 鉴权接口。
- **安全边界（L063 / L201 / L207 / L211）**：
  - **L063（WAL 一致性与原始服务可用性）**：对 `/var/lib/trading-platform*` 目录内的每个 SQLite 库，以对应目录属主身份（`setpriv`/`runuser` 降权到 `trading-platform` / `trading-platform-dex` / `trading-platform-market`）打开并调用 `sqlite3.Connection.backup(dst, pages=256, sleep=0.05)`（启用 `PRAGMA query_only=ON` 与 `busy_timeout=30000`），绝不以 `root` 直接打开服务账户目录中的 SQLite，防止产生 `root` 属主的 `-shm`/`-wal` 旁路文件破坏运行中服务；读取前拒绝非预期属主或链接形态的 `-wal`/`-shm`/`-journal`。同时保留 `asset-credential.key`、各策略账户凭据文件及 CrossEx 账本未决证据闭锁标记 `crossex-koru-<sha256>.hold`，确保恢复后资产账本可正常解密且不丢失 fail-closed 围栏。
  - **L201（root 不按路径读写服务可写目录）**：备份与受控恢复（`restore.sh --apply`）对服务可写目录（`DATA_DIR`/`DEX_STATE`/`MARKET_STATE`）均降权至目录属主，通过 `dir_fd` + `O_NOFOLLOW` + `O_CREAT|O_EXCL` + `fchmod(0600)` + `fsync` + `os.replace` 完成现场快照、原子恢复、旁路清理与 L207 清理，root 仅经管道收发字节，绝不按路径读写服务可写目录；`CONF_DIR`/`DEX_CONF_DIR` 同样使用 `dir_fd` + `O_NOFOLLOW` + `fchmod`/`fchown` 原子落盘，且非 root 属主的 `config.json` 不得借自定义 `secretsFile` 收编 root 属主文件。
  - **L207（吊销凭据防复活）**：显式排除 `read-token.json`、`http-session`、`access-url` 与 `.read-token-start-pending`，避免从历史备份恢复时复活已吊销的只读接口令牌或旧登录会话；受控恢复（`--apply`）落盘时降权同步清理生产数据目录内上述全部 4 个残余文件。
  - **L211（凭据不进环境变量与命令行）**：`backup.conf` 由严格白名单键值解析器读取（禁止 `source`/`eval`）；可选 `rclone` / `rsync` 仅接受 `0600 root:root` 单链接凭据/私钥文件路径，绝不经 systemd `EnvironmentFile`、命令行参数或日志传递或打印任何密钥。默认 systemd 单元开启 `PrivateNetwork=yes` 阻断联网。

### 1.3 失败表现与回滚（基线 `v0.306.0`）

- **备份执行失败**：
  - 在线快照、校验或打包任一步失败时立即中止退出，临时工作目录由 `EXIT` trap 清理；不生成半成品归档，**不删除任何已有历史备份**，正在运行的交易、控制、行情与 DEX 服务不受影响。
  - 若开启了异地同步钩子且远端同步失败，已落盘并通过本地校验的归档仍保留在 `BACKUP_DIR`，脚本打印脱敏错误并以退出码 `3` 退出，由 systemd / 运维巡检感知。
- **演练失败（`--dry-run` / `--drill`）**：
  - 外部 `.sha256` 缺失或不匹配、归档含符号链接/硬链接/越界路径、内部 `SHA256SUMS` 漏项或篡改、存在 L207 禁止文件或任一 SQLite `PRAGMA integrity_check` 非 `ok` 时立即以非零退出；绝不触碰生产目录。
- **受控恢复失败（`--apply`）**：
  - 归档校验或服务停止检查未通过前，生产目录零改动。
  - 正式写入前先在 `pre-restore-YYYYMMDDTHHMMSSZ`（`0700 root:root`）保留完整生产现场副本；若替换过程中发生磁盘满等 I/O 异常，打印现场副本路径并中止，管理员可由该目录直接还原。
- **版本回滚到 `v0.306.0`**：
  - 使用本版（或更新版）安装器执行：`sudo bash install.sh --version v0.306.0`（如部署使用了自定义 `TP_*` 目录变量，须按原环境变量传入）。
  - 安装器检测到目标版本 `v0.306.0` 不包含 `deploy/backup.sh` 时，会自动停用并移除托管的 `trading-platform-backup.timer` 与 `trading-platform-backup.service`（已手工 `systemctl mask` 的单元保留屏蔽状态），**保留 `BACKUP_DIR` 中已有归档与 `/etc/trading-platform-backup/backup.conf`**。
  - 也可在不降级程序的情况下单独停用：`sudo bash install.sh --disable-backup`。

### 1.4 本期不做（单独登记）

- **备份归档客户端加密（如 `age` / `gpg`）**：本期通过本机 `0700`/`0600` root 独占权限和远端传输加密（SSH/TLS 或远端存储服务端加密/rclone crypt）保护；如需本地归档静态加密，后续另立 R3 需求规划密钥托管与离线恢复流程。
- **Web 控制台触发备份或下载归档**：归档包含全量交易私钥与资产凭据，本期严禁通过控制面 HTTP 或只读令牌暴露任何备份读取/触发入口。
- **自动停服回滚与跨主机一键重建**：受控恢复需管理员在服务器终端显式确认 `--confirm-restore`，避免误操作中断线上持仓与在途订单。
- **增量/块级去重备份**：本期采用全量一致性快照 + 本地保留轮换，简化恢复演练与灾难重建依赖。
- **实时飞书告警推送集成**：首版仅由 systemd 日志（`journalctl -u trading-platform-backup.service`）及退出码暴露状态；现已在上方「脱敏状态文件与执行面只读告警通知（R3，#258）」通过 `@APP_DIR@/backup-status/status.json` 只读交接接入 `health-watch` 与飞书持久告警队列。

---

## 2. 备份范围与排除清单

| 目录来源 | 默认路径 | 纳入内容 | 排除内容与说明 |
| --- | --- | --- | --- |
| 主配置目录 | `/etc/trading-platform` | `config.json`、`secrets.json`、`login-password`、`environment`，以及 `config.json` 中 `secretsFile` 指向且位于该目录内的自定义密钥普通文件 | `*.example.json`、`*.tmp`、隐藏文件；若 `secretsFile` 指向配置目录外，仅在清单记录告警，不以 root 越界读取 |
| DEX 账户目录 | `/etc/trading-platform-dex` | `keys.env`（存在时） | 其他非托管文件 |
| 备份配置目录 | `/etc/trading-platform-backup` | 不进入归档（避免把远端同步凭据打包再上传至远端） | 单独线下保管 `backup.conf` / `rclone.conf` / SSH 私钥 |
| 主数据目录 | `/var/lib/trading-platform` | 全部活动 `*.sqlite`（通过 SQLite Online Backup API 生成单文件快照）、`environment`（数据目录环境绑定标记）、`asset-credential.key`、CrossEx 未决证据闭锁标记 `*.hold`（`crossex-koru-<sha256>.hold`）、资产账本争议失效标记 `asset.sqlite.cap-disputed-<64hex>/*`（L063）、`perpetual/opportunity-alerts.json`、策略账户/凭据/状态 `*.json`（如 `totp.json`、`*-account.json`、`*-credentials.json`、`live-keys.json`、`apyx-vault-setup.json`、`monitor-variational-session.json`、`alert-fallback.json` 等） | **L207 显式排除**：`read-token.json`、`http-session`、`access-url`、`.read-token-start-pending`；**瞬态文件排除**：`*-wal`、`*-shm`、`*-journal`、`*.tmp`、`.partial-*`、`before-import-*.sqlite`、`*.bak-*` |
| DEX 状态目录 | `/var/lib/trading-platform-dex` | 全部活动 `*.sqlite`（如 `varlighter.sqlite`、`lead.sqlite`、`ticks.sqlite`）及 `*.json`（如 `live-keys.json`） | 同上瞬态与备份旁路文件；可通过 `TP_BACKUP_EXCLUDE_DBS` 按精确文件名排除超大录制库 |
| 行情状态目录 | `/var/lib/trading-platform-market` | 全部活动 `*.sqlite` 及策略状态文件（`*.json`、`var-screener-retry-at`） | 同上瞬态与备份旁路文件 |
| 交接队列目录 | `/var/lib/trading-platform-import`、`/var/lib/trading-platform-update` | 均不纳入（一次性 IPC 交接队列） | 全部排除 |

## 3. 归档格式与校验链

单次备份在 `BACKUP_DIR` 内产出两个同前缀文件（均 `0600 root:root`）：

- `tp-backup-YYYYMMDDTHHMMSSZ.tar.gz`
- `tp-backup-YYYYMMDDTHHMMSSZ.tar.gz.sha256`

归档内部目录结构（均以 `tp-backup-YYYYMMDDTHHMMSSZ/` 为唯一顶层目录，仅允许普通文件与目录，零符号链接/硬链接）：

```text
tp-backup-20261218T031500Z/
├── manifest.json
├── SHA256SUMS
├── conf/
│   ├── config.json
│   ├── secrets.json
│   ├── login-password
│   └── environment
├── dex-conf/
│   └── keys.env
├── data/
│   ├── executor-live.sqlite
│   ├── asset.sqlite
│   ├── asset-credential.key
│   └── ...
├── dex-state/
│   ├── varlighter.sqlite
│   └── live-keys.json
└── market-state/
    └── ...
```

双层完整性校验：
1. **外层校验**：`tp-backup-*.tar.gz.sha256` 校验整个压缩归档字节，防止磁盘静默损坏或传输截断。
2. **内层校验**：`SHA256SUMS` 覆盖 `manifest.json` 及全部载荷文件；`manifest.json` 逐项记录 `path`、`group`、`name`、`kind`、`size`、`sha256`、`mode`、`ownerRole`、`sqliteIntegrity`、`tableCount`。演练与恢复时必须全部匹配，少文件、多文件或哈希不符均直接拒绝。

## 4. 运维操作手册

### 4.1 启用与停用每日自动备份

```bash
# 启用每日自动备份（默认目录 /var/backups/trading-platform，默认保留 14 份；沿用当前已装版本不联网）
sudo bash install.sh --enable-backup

# 自定义备份目录与保留份数
sudo bash install.sh --enable-backup --backup-dir /var/backups/trading-platform --backup-keep 30

# 查看定时器状态与下一次触发时间
systemctl status trading-platform-backup.timer
systemctl list-timers trading-platform-backup.timer

# 手工立即触发一次备份并查看日志
sudo systemctl start trading-platform-backup.service
sudo journalctl -u trading-platform-backup.service -n 50 --no-pager

# 停用自动备份（保留 /var/backups/trading-platform 下已有历史归档）
sudo bash install.sh --disable-backup
```

### 4.2 可选异地同步配置（默认关闭）

编辑 `/etc/trading-platform-backup/backup.conf`（必须保持 `0600 root:root`，单硬链接，非符号链接）：

```ini
# 基础参数
TP_BACKUP_KEEP=14
# 可选：当 /tmp 为小容量 tmpfs 时，指定大磁盘暂存目录（systemd 下需同步在 drop-in 的 ReadWritePaths 放行）
# TP_BACKUP_WORK_TMPDIR=/var/tmp
# 可选：按精确文件名排除超大逐笔录制库（逗号分隔）
# TP_BACKUP_EXCLUDE_DBS=ticks.sqlite,cex-wick-recording.sqlite

# 异地同步模式：off（默认）| rclone | rsync
TP_BACKUP_REMOTE_MODE=off
# TP_BACKUP_REMOTE_DEST=offsite-crypt:trading-platform-backups
# TP_BACKUP_RCLONE_CONFIG=/etc/trading-platform-backup/rclone.conf
# TP_BACKUP_RSYNC_SSH_KEY=/etc/trading-platform-backup/rsync_id_ed25519
# TP_BACKUP_RSYNC_KNOWN_HOSTS=/etc/trading-platform-backup/known_hosts
# TP_BACKUP_REMOTE_TIMEOUT=300
```

> [!IMPORTANT]
> 默认 `trading-platform-backup.service` 开启了 `PrivateNetwork=yes`、`RestrictAddressFamilies=AF_UNIX` 与 `ProtectHome=yes`，在 `TP_BACKUP_REMOTE_MODE=off` 时彻底阻断出站网络且隔离 `/root`。
> 开启 `rclone` 或 `rsync` 异地同步前，须执行 `sudo systemctl edit trading-platform-backup.service` 添加 drop-in 放开网络，并确保 `rclone.conf` 或 SSH 私钥权限为 `0600 root:root`：
> ```ini
> [Service]
> PrivateNetwork=no
> RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
> ```
> 若使用 `rsync` over SSH，**不要**把公钥放在 `/root/.ssh/known_hosts`（单元开启了 `ProtectHome=yes`，沙箱内不可见），须将目标主机公钥写入 `TP_BACKUP_RSYNC_KNOWN_HOSTS`（默认 `/etc/trading-platform-backup/known_hosts`，`0600 root:root`，例如 `sudo ssh-keyscan -H <远端主机> | sudo tee /etc/trading-platform-backup/known_hosts >/dev/null && sudo chmod 600 /etc/trading-platform-backup/known_hosts`）；脚本对全部 SSH 同步统一强制 `BatchMode=yes`、`StrictHostKeyChecking=yes` 与 `UserKnownHostsFile=<该路径>`。

### 4.3 定期恢复演练（推荐每周执行，零生产影响）

```bash
# 1. 只读快速核验（校验外/内 SHA-256、归档安全与全部 SQLite 完整性，自动清理临时目录）
sudo bash /opt/trading-platform/current/deploy/restore.sh --dry-run \
  /var/backups/trading-platform/tp-backup-20261218T031500Z.tar.gz

# 2. 隔离目录完整恢复演练（生成恢复后的目录树与 drill-report.json，不动任何生产路径）
sudo bash /opt/trading-platform/current/deploy/restore.sh \
  --drill /tmp/tp-drill-20261218 \
  /var/backups/trading-platform/tp-backup-20261218T031500Z.tar.gz

# 检查演练报告后清理演练目录（含解密后的配置与库，演练完务必删除）
sudo cat /tmp/tp-drill-20261218/drill-report.json
sudo rm -rf /tmp/tp-drill-20261218
```

### 4.4 生产灾难恢复（受控流程）

> [!CAUTION]
> 正式恢复会覆盖配置、密钥与交易执行库。恢复旧快照前，**务必先在各交易所核对当前真实持仓与挂单**，避免用较早的本地状态库覆盖最近已成交的仓位记录。

```bash
# 1. 先做只读演练确认目标归档完好
sudo bash /opt/trading-platform/current/deploy/restore.sh --dry-run \
  /var/backups/trading-platform/tp-backup-YYYYMMDDTHHMMSSZ.tar.gz

# 2. 停止全部平台服务、定时器与特权助手（确认无主进程残留）
sudo systemctl stop \
  trading-platform-backup.timer \
  trading-platform-backup.service \
  trading-platform-crowdsec.timer \
  trading-platform-crowdsec.service \
  trading-platform-update.path \
  trading-platform-update.service \
  trading-platform-import.path \
  trading-platform-import.service \
  trading-platform-control.service \
  trading-platform-dex.service \
  trading-platform-market.service \
  trading-platform.service

# 3. 执行受控恢复（自动先备份当前生产现场到 pre-restore-<时间戳>，再原子替换并还原权限）
sudo bash /opt/trading-platform/current/deploy/restore.sh \
  --apply /var/backups/trading-platform/tp-backup-YYYYMMDDTHHMMSSZ.tar.gz \
  --confirm-restore

# 4. 用执行账户核验配置语法，再通过安装器或 systemctl 启动服务
sudo runuser -u trading-platform -- /opt/trading-platform/runtime/node-v24.15.0-linux-x64/bin/node \
  /opt/trading-platform/current/src/service/main.ts \
  --config /etc/trading-platform/config.json --check-config

# 若安装了标准发布包，直接重跑安装器即可校验配置并按序恢复全部服务
sudo bash /opt/trading-platform/current/deploy/install.sh --version v0.306.0
# （或使用对应备份时的平台版本）
```

## 5. 验证覆盖

- **Windows / Linux 跨平台单测（`test/backup.test.ts`）**：
  - 静态核验脚本 LF 换行、`set -euo pipefail`、systemd 单元加固项、`package.sh` / `install.sh` / `test-install.sh` 联动一致性。
  - 直接提取并实跑 `backup.sh` 与 `restore.sh` 内嵌 Python 引擎：验证 WAL 未 checkpoint 写锁场景下的在线一致性备份、L207 排除 `read-token.json`/`http-session`/`access-url`、保留 `asset-credential.key`、符号链接/硬链接拒绝、tar 内符号链接与路径穿越拒绝、外层与内层 SHA-256 篡改拒绝、损坏 SQLite 拒绝、`--drill` 完整性检查与表计数核对、本地保留份数轮换。
- **Linux 端到端验收（`deploy/test-backup.sh`）**：
  - 在独立临时沙箱（`TP_TEST_MODE=1`）运行完整 `backup.sh`、`restore.sh` 与 `install.sh --enable-backup` / `--disable-backup`，实测并发 WAL 写入在线备份、`0600`/`0700` 权限、外部/内部校验和篡改拒绝、符号链接与硬链接拒绝、保留份数轮换、`rclone`/`rsync` 替身钩子无密钥泄露、`--dry-run`、`--drill` 隔离演练及 `--apply --confirm-restore` 现场备份与旧 `-wal` 清理。
- **未在本机（Windows）运行**：真实 Linux `systemd` 定时器激活、非 root `setpriv` 多账户跨 UID 切换与 `shellcheck deploy/*.sh`（待 Linux CI 验收）。
