# 安装与在线更新独立审查

2026-12-16，R3。范围为 [#211](https://github.com/hxx344/trading-platform/issues/211)、[#212](https://github.com/hxx344/trading-platform/issues/212) 与 [#224](https://github.com/hxx344/trading-platform/issues/224)。回滚使用本批安装器、原安装路径和 `--version v0.287.0`。恢复旧助手后，自定义目录升级先使用当前安装脚本。

## 范围与方法

- 首审 `d2e38fc9..94e5539a`。两名隔离上下文的只读审查者分别核对 root 更新与目录传递、DEX 接管与旧拓扑交接。按 D1–D7 核对生产入口、失败路径和断言。作者另按 Codex Security 的补丁风险检查项核对固定差异中的信任来源、使用时机和回退路径。
- 增量复审 `94e5539a..46c4cf76`。新只读审查者仅看本轮修改、直接调用方和对应测试。两项问题均已修正，静态复审未发现新增 P0–P2。**真实 Linux 验收仍待集成，不据此放行发布。**
- 生产文件为 `deploy/install.sh`、`deploy/trading-platform-update.service`、`src/service/update-helper.ts`。测试文件为 `deploy/test-install.sh`、`deploy/test-platform-systemd.sh`、`deploy/test-dex-handoff.sh`、`test/update.test.ts`。模块文档为 [在线更新](../update.md) 和 [DEX 接管](../dexspread.md)。

## 审查结论

| 发现 | 处理与证据 |
| --- | --- |
| P0-1。两路首审发现同一问题，按较高等级记录。首次查询成功，候选切换后对外部原型的查询持续失败，准备回退记录时再次中止，无法激活上一版。 | `46c4cf76` 在 `deploy/install.sh` 的 `resolve_dex_mode`、`prepare_record` 和自动回退调用点区分前进与恢复。初查未知拒绝切换，自动回退时独立 DEX 保持待机，保留平台屏蔽与旧拓扑交接的优先级。新增 `dex-keys` 的 `CI_UNKNOWN_XYZ=late`，要求第二次起查询失败，原版本、执行进程目录、库归属、禁用状态及回执诊断一致。 |
| P2-1。更新会把自定义工作台导入源改回默认文件，测试单元额外注入变量掩盖了这一点。 | `46c4cf76` 从已安装的可信导入单元提取 `--workbench-env` 路径，不加载文件内容。移除离线测试的额外注入，`execution` 在升级成功和失败回退后都核对实际导入单元。 |

外部原型仍活跃或有主进程时，屏蔽状态不再触发平台 DEX 启动。平台 DEX 自身被屏蔽且已删除组件链接时，旧拓扑交接仍使用现有工具来源和 `.dex-db` 标记。更新请求仍只接受编号、版本和时间，目录来自安装单元，持锁核对后才配置组件。旧助手缺少路径且无可信 DEX 单元时中止更新，避免初始化空配置或切换状态库。未修改数据库结构、交易逻辑或页面。

## 已运行

Windows 原生 Node 24.22.1，定向用例合计 9 项通过。安装脚本更新后重跑直接使用其内容的 3 项，其他用例复用同一版助手的结果。两次提交均通过 `git diff --check`。

```powershell
node --test --test-name-pattern="在线更新助手：核对|在线更新助手：旧单元|在线更新助手：下载期间|在线更新助手：通过 SHA|在线更新助手：install.sh|在线更新助手：root|更新交接沿用" test/update.test.ts
node --test test/control-update.test.ts
node --test --test-name-pattern="在线更新助手：核对|在线更新助手：下载期间|在线更新助手：install.sh" test/update.test.ts
```

## 未运行与集成验收

按分工由主会话在集成提交运行全仓类型检查、构建、ShellCheck 及 `ci.yml` 的 `install_full=true`。本工作树没有执行 Linux、WSL、真实服务或生产操作，没有独立推送和发布。以下均为待核实的运行证据。

- `install` 第 5 部分检查单独及同时自定义目录、逐项丢参变异、旧助手首次升级与不可信单元。
- `platform-systemd / execution` 核实真实更新服务、离线安装子进程、候选启动失败回退、原库 inode、模拟未决记录及原目录回执。
- `platform-systemd / dex-keys` 核实原型被屏蔽后仍活跃、恢复旧加载判断的变异、首次与晚期查询失败、已停对照及重新启用。
- `platform-systemd / dex-handoff` 核实原有四个中断点、移除备选工具来源时回退失败、保留屏蔽直接回退 v0.89.0、复制后中断重跑、WAL 最新行和唯一写者。
