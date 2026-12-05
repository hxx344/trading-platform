# 期权模块 AI 提案与跨到期日组合手动确认（v0.191.0）审查记录

- **日期**：2026-12-06
- **范围**：工作树分支 `futures_short_position_holding` 相对 `origin/main`（`eedc46bc`，`v0.190.0`）的全部改动，新增与修改文件见 `docs/options.md`「AI 提案与跨到期日组合（`agy -p`，手动确认）」影响面。
- **等级与审查方式**：**R3（高风险）** — 涉及 Bybit 实盘 1–4 腿含跨到期日自定义组合的计划生成、风险/保证金预留、先买后卖限价跟价与收益退役核算、`options.sqlite` 写入 `mode: 'ai_custom'` 任务、新增独立库 `options-ai.sqlite`、`agy -p` 无头子进程隔离执行、页面实盘确认弹窗与飞书告警分类。执行两轮独立只读子代理审查（第一轮拆分「后端/风控/子进程安全」与「前端/确认链路/CSP」双路全量审查，第二轮独立复核子代理逐项核验全部修复项）。
- **回滚版本**：`v0.190.0`（`sudo bash install.sh --version v0.190.0`，不改动 `config.json` 与 `secrets.json`；`options-ai.sqlite` 旧版本不读，已开出的 1–4 腿 `ai_custom` 持仓旧版本 `closeSnapshot` 仍可手动平仓）。

## 审查结论

最终状态：**P0 = 0，P1 = 0，P2 = 0（全部已修复并复核）**，满足 R3 合并门槛。

### 已核实维度（D1–D7）

- **D1 交易正确性与风控口径**：`analyzeCustomCoverage` 按 Call/Put 分别从远到期到近到期扫描累积净头寸，准确识别限定风险（`defined`）、跨期覆盖（`calendar_covered`）与裸卖/反向日历/空头比例/风险逆转（`naked_short`）；`reserveCustomRisk` 保持买腿权利金+手续费预留与卖腿 `shortOrderMargin`×缓冲（绝不因买腿冲抵）单调性；跨期裸卖 Put 按远到近仅允许 `buy.expiry >= sell.expiry` 的买 Put 冲抵并叠加 Call 错配，杜绝反向 Put 日历算出 0 亏损；跟价期 `reservedLossUsd` 严格单调；先买后卖执行序（开仓买腿未全成绝不发卖腿、平仓先买回空腿）与 `performance.ts` 跨期逐腿退役/盯市浮盈/排除单期综合曲线核算正确。
- **D2 状态、乐观锁与生命周期**：`ai-service.ts` 单飞锁、15 秒手动冷却、`cancelRun` 强绑定 `runId`（L202）、`saveSettings`/`forceDisableSchedule` 原子递增 `revision`（L089）；分析结束后重读最新设置再校验与推送，持仓中幻觉 `open` 判为 `invalid` 绝不误推飞书；`startTask` 在 `readPmBaseline` 前后双次通过 `recheckCustomProposal` 复核提案仍为 `active` 并单调收紧限额（L091）；前端 `OptionsAi.tsx` 采用 `{ baseRevision, baseSettings, draft }` 模式，保存/重载时禁用表单，保存后不回退旧修订，「载入最新设置」主动拉取并 `commit`。
- **D3 失败路径与有界恢复**：`CUSTOM_MAX_EXPIRY_MS = 150 天` 贯通提示词选链、服务端校验与引擎建单，确保位于引擎 180 天平仓退役核对窗口之内；`executeRun` 全程纳入 `try/catch/finally` 且非致命写库全部经 `safeStoreWrite` 兜底，未持久化提案不发飞书，防止运行期 SQLite 异常触发 `unhandledRejection` 击穿主进程；`createOptionsSupervisor.start()` 内 AI 初始化纳入内层 `try` 确保异常释放 `aiStore`、`options.sqlite` 与账户锁；`auth_expired` 自动暂停定时分析并单轮去重告警，手动成功后自动恢复；`readKlines`/`readNews` 与 `ai-runner` 全程使用 `anySignal`（零 `AbortSignal.any`，L206）。
- **D4 安全、鉴权与观测边界**：仅观测 Bybit 期权账户持仓/Greeks/健康度，不读其他交易所或模块持仓；`agy -p` 子进程使用 `shell: false`、严格白名单环境（不继承任何交易密钥）、`0o700` 隔离工作目录、`0o600` 临时 Schema 文件 `finally` 清理、`--mode plan --sandbox --disable-slash-commands`、stdout/stderr 字节上限与进程组强杀并销毁管道；`MODEL_SLUG_RE` 拒绝前导 `-` 与空白防参数混淆；EQN 快讯清洗并包裹每轮随机 nonce 边界；所有 `/api/options/ai*` 位于会话鉴权（401）与 `x-pa-executor`（403）之后，未入只读令牌白名单一律 403；`POST /api/options/plans` 通过 `exactKeys` 禁止客户端伪造腿或越权覆盖限额；前端零自动下单，`PlanDialog` 确认态直接绑定 `confirmedPlanId === plan.planId`（零单帧窗口），`prepareProposalPlan` 卸载即中止并守卫 `onOpenPlan`。
- **D5–D7 前端、测试与文档**：CSP 零内联样式与脚本，`.options-desk .ai-*` 全部使用设计令牌；`formatPlanLimit` 消除科学计数法，`startBody` 兼容 Unicode 负号 `−`，`payoffCurve` 适配同行权价跨式；`docs/options.md` 与 `docs/frontend.md` 已同步回填。

### 各轮问题与处理

| 轮次 | 级别 | 位置 | 问题摘要 | 处理 |
| --- | --- | --- | --- | --- |
| R1-后端 | P0 | `src/options/strategy.ts` | 跨期含裸卖 Put 分支直接代数求和并忽略 Call 腿，反向 Put 日历可错算 0 最大亏损 | 已修复：新增 `conservativeCrossExpiryPutLoss` 按远到近仅允许 `buy.expiry >= sell.expiry` 冲抵，并叠加 `conservativeCrossExpiryMismatch(callLegs)`；补反向 Put 日历与混合组合单测 |
| R1-后端 | P0 | `src/options/ai-service.ts` | `executeRun` 入口读/写及 `catch` 内 `saveRun` 未隔离异常且 `entry.promise` 无 `.catch`，运行期 SQLite 故障可触发 `unhandledRejection` 击穿主进程并卡死单飞锁 | 已修复：全流程移入 `try/catch/finally`、封装 `safeStoreWrite`、未持久化直接退出不发飞书、`entry.promise` 挂 `.catch`；补运行期写库故障单测 |
| R1-后端 | P1 | `strategy.ts`、`ai-context.ts`、`ai-service.ts`、`engine.ts` | 缺少最长到期日上限，开出 >180 天远月腿将超出引擎 `HISTORY_LIMIT_MS` 永久无法退役 | 已修复：新增 `CUSTOM_MAX_EXPIRY_MS = 150 天` 并在 4 处统一拦截（`expiry_too_far`）及补单测与文档 |
| R1-前端 | P1 | `web/src/OptionsAi.tsx` | 设置草稿未绑定基线修订被轮询绕过乐观锁、保存后被旧缓存回滚、409 重载未拉远端 | 已修复：改为 `{ baseRevision, baseSettings, draft }`、提交 `baseRevision`、保存/重载禁用控件并 `resource.commit`、主动拉取最新设置 |
| R1-前端 | P1 | `OptionsAi.tsx`、`OptionsPage.tsx` | 切换页签后在途 `prepareProposalPlan` 仍会弹窗覆盖；`PlanDialog` `confirmed` 存在 1 帧窗口 | 已修复：卸载 `AbortController` + `mountedRef`、`onOpenPlan` 守卫 `planRef`/`sendingRef`、`PlanDialog` 改为 `confirmedPlanId === plan.planId` |
| R1-后端 | P2 | `ai-service.ts`、`engine.ts`、`service/options.ts`、`ai-schema.ts`、`ai-runner.ts`、`ai-store.ts` | 分析后沿用旧设置与持仓中推 `open` 飞书；30s 计划期内未重查提案状态；`reservedLossUsd` 未单调；`MODEL_SLUG_RE` 允许前导 `-` 与空格；`supervisor.start()` 锁清理漏 AI 初始化；输出超限重复强杀与前置拉取未联动中止信号；提案替换非单事务 | 全部已修复并补齐单测与文档说明 |
| R1-前端 | P2 | `styles.css`、`OptionsPage.tsx`、`options-form.ts`、`OptionsAi.tsx`、`test/options-ai-form.test.ts` | `options.css` 按钮 100% 宽覆盖；净支出科学计数法/移动端负号/`maxLossUsd` 与裸卖/跨期提示缺失；同行权价跨式横轴塌缩；390px `.ai-pill` 不折行与双边框；双模块停用未挡；缺少前后端契约联调单测 | 全部已修复并补齐单测 |
| R2-复核 | P2 | `web/src/OptionsPage.tsx`、`OptionsAi.tsx`、`ai-runner.ts` | 双模块停用空态分支排在 `desk`/`positions` 之后导致默认页不触发；保存瞬态 `remoteChanged` 闪动；`onOutputLimit` 覆盖已有 `abortReason` | 已修复：空态移至 `shellPending` 之后并调整页头；`remoteChanged` 改为 `>` 且保存即 `commit`；`onOutputLimit` 判 `abortReason !== null` |

## 已运行与未运行

- **已运行（本机 Windows）**：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - 定向与回归单元测试：`test/options-custom.test.ts`、`test/options-ai-context.test.ts`、`test/options-ai-runner.test.ts`、`test/options-ai-service.test.ts`、`test/options-ai-http.test.ts`、`test/options-ai-form.test.ts`、`test/options.test.ts`、`test/options-performance.test.ts`、`test/options-m50.test.ts`、`test/options-hedge.test.ts`、`test/options-rfq.test.ts`、`test/options-isolation.test.ts`、`test/options-form.test.ts`、`test/feishu-alerts.test.ts`、`test/trading-module-http.test.ts`、`test/read-token.test.ts`（白名单过滤用例）（全部通过）
  - 替身后端浏览器验收（`scripts/dev-options-ai.ts` 仅监听 `127.0.0.1`）：1280×860 与 390×844 通过跨期看涨对角生成→`PlanDialog` 确认下单→`#/options/orders` 展示双腿成交→返回标记「已提交执行」并拦截新开仓、单期牛市价差 SVG 盈亏图与忽略、无效合约风控拦截、`auth_expired` 横幅、设置保存；零横向溢出、零 JS 报错、零 CSP 违例。
- **未运行（交由 Linux CI 或实机核实）**：
  - Windows 跳过的 Linux-only 用例（`test/options-isolation.test.ts` 服务进程用例、`test/read-token.test.ts` `0o600` 文件权限、`test/any-signal.test.ts` POSIX 路径断言）及全套 `deploy/test-install.sh`，由推送后的 GitHub Actions Linux CI 覆盖；
  - 真实 Bybit 主网实盘下单与 Linux 生产机上真实 `agy -p` + `agy acp --login` 实机调用。

## v0.192.1 实机参数修正补充（2026-12-06，R2）

- **问题**：Ubuntu 实机验证发现真实 `agy` 将 `-p` 后的下一个参数解析为提示词（`--input-format text` 不读 `stdin`），且 `--disable-slash-commands` 会让 `--mode plan` 失效。
- **修复**：`src/options/ai-runner.ts` 将 `-p <prompt>` 移至参数末尾、移除 `--input-format text` 与 `--disable-slash-commands`、增加 `--settings '{"toolPermission":"strict"}'` 并做 `<= 96 KiB` 提示词长度守卫与 `stdin.end()`；同步更新 `test/options-ai-runner.test.ts` 与 `docs/options.md`。
- **验证与复核**：本机调用真实 `agy` 端到端通过 `createAgyCliRunner` + `AI_PROPOSAL_JSON_SCHEMA` + `parseAiModelOutput` 实测（返回 `status: SUCCESS`、零 stderr 警告）；独立只读审查 **APPROVE（P0/P1 = 0）**；回滚版本 `v0.192.0`。
