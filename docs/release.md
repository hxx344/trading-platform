# 合入与发布

本流程供所有代理和 [Claude Code 的 /release](../.claude/skills/release/SKILL.md) 共用。按 [审查标准第 6 节](code-review.md#6-流程) 确认合入门槛，按 [CI 与验收](ci.md) 处理平台验证和失败恢复。使用已连接的 GitHub 工具查看运行和正式版，能力不足时用下文的 `gh` 命令。

## 确认待推范围

```sh
git fetch origin --tags
git status --short --untracked-files=all
git log --oneline origin/main..HEAD
git diff --stat origin/main...HEAD
git merge-base --is-ancestor origin/main HEAD
```

检查每个待推提交，不只看最后一笔或最终文件差异。主线已前进时按 [开工前同步](../AGENTS.md#开工前同步) 重新对齐。排除他人提交、临时文件和凭据，必要时从 `origin/main` 建独立工作树，只移入本次改动。禁止强推、跳过钩子或挪用其他任务的工作区。待推为空时核对是否已有对应发布在运行，避免重复发版。

| 整个待推区间 | 处理 |
| --- | --- |
| 仅纯文档 | 自审事实、链接和差异，直接 `git push origin HEAD:main`，核实远端并按下文同步主工作树。不改版本、不打标签、不等无关 CI。 |
| 代码、配置或测试，用户明确只合入 | 通过相应检查与审查，完成必要预验后直接推主线，核实远端并等待要求的 CI。 |
| 正常发布，含代码与文档混合 | 先在本地备齐改动、审查记录、版本提交和标签。仅在正式推送时更新主线，一次推送主线与版本标签，不开 PR。 |

## 核对合入门槛

- 各改动提交按 [提交信息](code-review.md#提交信息) 留下更新说明、风险等级和真实检查结果。更新说明与内容同一行。纯文档只写改动，版本提交不重复更新说明。保留真实作者和所需署名，核验署名行。
- 按风险完成自审、独立审查、修复与复核。R2/R3 在 [审查记录](reviews/) 中覆盖实际提交范围，写明回滚版本。P0、P1 必须清零，P2 修复或登记。缺少证据先补齐，第三轮仍有 P0/P1 按审查标准重新对齐方案。
- 核对模块文档、变更范围和验收记录。发布前确认 `pnpm check`、`pnpm build:web`、定向测试及适用的浏览器验收通过。相同输入和环境下复用已有结果。遵循 [项目检查规则](../AGENTS.md#检查)，禁止 WSL。

## 合入前预验

普通发布由最终 SHA 的主线 CI 把关，无需再跑一套分支 CI。需要在合入前验证 Linux 行为、变更安装脚本或部署激活、用户明确要求时，才单独预验。涉及安装脚本或部署激活时必须选择 `install_full=true`，等待完整安装顺序及九组真实 systemd 验收。已有相同候选 SHA、参数和环境的合格结果可复用。

在版本提交前将候选 SHA 推到本任务独立的非主线分支。即便本地检出 `main` 或处于分离 HEAD，也必须写明远端分支，不把当前分支名直接用作推送目标。以下为 PowerShell 示例，推送目标固定在 `codex/` 下。

```powershell
$candidate = git rev-parse --verify HEAD
if ($LASTEXITCODE -ne 0) { throw '无法确定候选提交' }
$branch = "codex/preflight-$candidate"
git push origin "${candidate}:refs/heads/$branch"
if ($LASTEXITCODE -ne 0) { throw '预验分支推送失败' }
```

确认远端预验分支指向候选 SHA 后，安装脚本或部署激活用 `gh workflow run ci.yml --ref $branch -f install_full=true`。其他预验仅运行 `gh workflow run ci.yml --ref $branch`。不要为一次候选同时触发两种运行。

按仓库、工作流、`workflow_dispatch`、分支、触发时间及 `headSha` 定位本次运行，核对实际执行的步骤，不能只取第一条结果。用 `gh run watch <id> --exit-status` 或等效工具等待。失败按 [重试规则](ci.md#失败与重试) 处理。预验通过只证明候选提交满足合入要求，不能替代正式发布门禁。

## 版本与原子推送

1. 比较 `node -p "require('./package.json').version"` 与 `git describe --tags --abbrev=0 origin/main`，基准不一致先查明。标签只用于核对版本，回滚目标另查已成功发布、有可用附件且兼容当前数据的正式版。用户指定的版本须高于当前版。默认有 `feat` 升次版本，只有 `fix`、`perf`、`refactor`、`chore` 时升修订号。核对本地和远端均无同名标签。
2. 版本提交只改 `package.json` 的 `version`，检查暂存差异。标题为 `chore(release): v<版本> <一句摘要>`，正文标 R1，记录实际核对结果和 CI 门禁。创建指向该提交的轻量标签 `git tag v<版本>`，确认本地标签和 HEAD 一致。
3. 核对主线基准未变、全部必要检查通过，再执行唯一的正式推送。将占位符替换为实际版本。

```sh
git push --atomic origin HEAD:main v<版本>
```

若推送失败，先查询远端分支与标签以排除已成功但回执丢失。不得删除、移动或覆盖已推送的标签。只有确认远端无此标签且本地标签为本次创建时，才可移除本地候选标签。遇主线前进，重新对齐、核对版本号与受影响的审查和检查，重新打标。代码问题已推主线时另做修复提交，用新版本发布。

## 核实交付

- `git fetch origin` 后用 `git merge-base --is-ancestor <提交> origin/main` 核对目标已包含该提交。发版还要用 `git ls-remote origin refs/tags/v<版本>` 核对标签等于发布 SHA。
- 用 `git worktree list` 找到检出本地 `main` 的主工作树。仅当其干净且可快进时执行 `git -C <主工作树> merge --ff-only origin/main`，否则跳过并说明原因。
- 正式发布按发布 SHA 查询 [主线 CI](../.github/workflows/ci.yml) 及 [发布工作流](../.github/workflows/release.yml)，按标签核实发布运行，确认主线 CI 或门禁认可的补验通过，并单独确认对应发布运行成功。补验不能替代签名和发布，发布已失败时还须重跑失败任务并核实结果。主线登记需时间，优先等待运行结束，异常按 [CI 与验收](ci.md#发布门禁) 处理。
- 核对 GitHub Release 为正式版、附件已锁定、说明包含本次更新。确认签名和校验步骤通过，附件齐全，包括 `trading-platform.tar.gz`、`install.sh`、`install-watch.sh`、`install-mev-worker.sh`、`main_watch.py`、`bootstrap.sh`、`components.json`、`SHA256SUMS` 和 `SHA256SUMS.sig`。
- 汇报提交、目标、验收结果与未验证项。发版时提供版本、正式版和运行链接、主要变化及适用的回滚版本。服务器升级由用户自行执行。
