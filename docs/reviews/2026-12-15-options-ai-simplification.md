# 期权 AI 提案内容与决策页面精简审查记录

- 日期：2026-12-15
- 功能基线：`651a529b`（`feat(options): 精简期权 AI 提案内容与决策页面布局`，原开发基线 `668a539e`，已无冲突变基至 `v0.286.0` 主线 `d34c2829`）；审查修复：`0754848c`（原 `ffce448c`）；首屏包预算拆分：`53a89008`（原 `9ce27c5c`）
- 范围：`d34c2829..HEAD`，覆盖 `src/options/ai-context.ts`、`src/options/ai-schema.ts`、`src/options/ai-service.ts`、`web/src/App.tsx`、`web/src/OptionsPage.tsx`、`web/src/options-ai-notice.ts`、`web/src/options-ai-form.ts`、`web/src/OptionsAi.tsx`、`web/src/options-ai.css`、`web/src/styles.css`、`scripts/dev-options-ai.ts`、`test/options-ai-context.test.ts`、`test/options-ai-form.test.ts`、`test/options-ai-service.test.ts`、`web/browser/options-ai-multi-group.test.mjs`、`docs/options.md`、`docs/frontend.md`
- 等级：R2（调整 AI 提案提示词、Schema 字段上限、飞书提案文案与前端决策页重排，不改动下单执行、风控校验与数据库结构）
- 审查方式：作者自审；一路独立只读子代理审查（原基线 `d768caff..668a539e`）
- 回滚版本：`v0.286.0`。不改动 `options-ai.sqlite` 表结构、`AiModelOutput` 12 个字段及 `config.json`，执行 `sudo bash install.sh --version v0.286.0` 即可无损回滚。

## 结论

P0、P1 为 0；独立审查提出的 4 项 P2 与 1 项 P3 均已在 `ffce448c` 全部修复并补齐自动化测试验证，达到 R2 合并门槛。

## 首轮问题与处理（`d768caff..668a539e`）

| 级别 | 问题 | 处理与证据 |
| --- | --- | --- |
| P2 | `web/src/styles.css` 中 `.options-desk .ai-toolbar-panel`（桌面与 640px 媒体查询）与 `.ai-hero-panel` 选择器权重为 `(0,2,0)`，会被懒加载的 `options.css` `.options-desk .panel` 覆盖 | 提升为 `.options-desk .ai-panel.ai-toolbar-panel`、`.options-desk .ai-panel.ai-hero-panel` 与 `.options-desk .button.close-button.tracked-group-close`；在 `web/browser/options-ai-multi-group.test.mjs` 新增 1280px（`14px 18px`）与 390px（`12px 14px`）`getComputedStyle` 断言并通过 |
| P2 | `src/options/ai-schema.ts`、`src/options/ai-service.ts`、`web/src/options-ai-form.ts` 软截断直接按 UTF-16 下标切片，非 BMP 字符（如 Emoji）落在截断边界会产生孤立高代理项 | 在 `src/options/ai-schema.ts` 抽离并复用代理对安全截断函数 `truncateWithEllipsis`（后端及飞书标题共用），在 `web/src/options-ai-form.ts` 同步增加孤立高代理回退保护，并在两份单测补充边界用例 |
| P2 | `web/src/options-ai-form.ts` `summarizeProposalText` 以 `i + 1 === head.length` 判定英文句点句界，会误截断落在上限边界的小数（如 `100.5k`） | 改为核对原串 `i + 1 === compact.length \|\| compact[i + 1] === ' '`，并在 `test/options-ai-form.test.ts` 补充小数边界截断用例 |
| P2 | 浏览器与单元测试边界缺口：`close=all` 用例标题含 1280px 但仅测 390px；缺少 `invalid`/`expired` 浏览器态与 `-USDT`/`-USDC` 合约标签单测 | 在 `web/browser/options-ai-multi-group.test.mjs` 补齐 `close=all` 1280px 核验及 `invalid`（风控拦截横幅与禁用按钮）、`expired`（状态转已过期与禁用按钮）场景；在 `test/options-ai-form.test.ts` 补齐 `-USDT`/`-USDC` 用例 |
| P3 | `scripts/dev-options-ai.ts` 顶部 4 步说明注释未同步更新为新增 `wait` 后的 5 步顺序 | 已更新顶部注释与实际 5 步演示顺序一致 |

## 已运行与未运行

- 已运行（修复提交 `ffce448c` 上实测）：
  - `pnpm check`：通过。
  - `pnpm build:web`：通过（693ms）。
  - 7 份定向单元测试（`test/options-ai-context.test.ts`、`test/options-ai-form.test.ts`、`test/options-ai-service.test.ts`、`test/options-ai-http.test.ts`、`test/options-ai-reopen.test.ts`、`test/options-custom.test.ts`、`test/feishu-alerts.test.ts`）：全部通过。
  - 浏览器自动化验收：`node --test --test-reporter=dot web/browser/loading.test.mjs`（全部通过，严守 600KB 首屏入口预算）、`node --test --test-reporter=dot web/browser/options-ai-multi-group.test.mjs`（全部通过，覆盖 1280px/390px、`open`/`close=all`/`wait`/`hold` 历史长文折叠/`invalid`/`expired`、懒加载样式计算值、零横向溢出与零 CSP 违例）；`node --test --test-reporter=dot web/browser/options-custom.test.mjs`（全部通过）。
  - `git diff --check`：通过。
- 未运行与待实测：
  - 本机 Windows 未跑全量 `pnpm test` 与 Linux `install.sh` / systemd 验收，推送后交由 GitHub Actions `ci.yml` 覆盖。
  - 未在生产服务器触发真实 `agy -p` 生成提案，待用户升级后结合实际输出观察提示词精简效果。
