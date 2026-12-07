# 全平台飞书提醒卡片化与 Apyx 告警精简（v0.208.0）代码审查记录

- **日期**：2026-12-08
- **目标版本 / 回滚版本**：`v0.208.0` / **`v0.207.0`**（`sudo bash install.sh --version v0.207.0`；`notify.sqlite` / `notify-monitor.sqlite` 的 `outbox` 表仅新增可空列 `card_json TEXT`，且所有自定义卡片行仍写入脱敏可读的 `outbox.text`，旧版 `v0.207.0` 显式按旧列读写并自动忽略 `card_json`，零迁移无损回滚；`apyx.sqlite` 与副服务器 `main-watch` 配置/状态零结构变动）
- **风险等级**：**R2（中风险）** — 改造全平台飞书通知发送格式为 Card JSON 2.0、扩展 `outbox` 表可空列、引入 Apyx 告警同轮合并与状态机批提交边界，以及副服务器 `main-watch` 卡片发送；不触碰实盘下单/平仓/对冲/划转/热钱包/鉴权/只读令牌、`install.sh` / systemd 单元、`config.json` / `secrets.json` 或既有 `summary.ts` 定时摘要。
- **审查方式**：两轮隔离上下文独立只读子代理审查（第 1 轮全量 D1–D7 审查 + 第 2 轮增量复核）
- **变更范围**：
  - 新增：`src/service/feishu-card.ts`、`test/feishu-card.test.ts`
  - 修改：`src/service/feishu.ts`、`src/service/main.ts`、`src/service/apyx.ts`、`src/apyx/alerts.ts`、`src/apyx/feed.ts`、`deploy/main-watch/main_watch.py`、`deploy/main-watch/test_main_watch.py`、`test/service.test.ts`、`test/feishu-deposit.test.ts`、`test/apyx-alerts.test.ts`、`docs/apyx.md`、`docs/feishu-alerts.md`、`docs/watch.md`

## 一、已核实内容

1. **意图与范围**：覆盖全仓全部 5 处 TS 飞书发送入口（`feishu.ts` 出站队列、`main.ts` 行情测试与永续机会直发 / 期权 IV 测试 / Apyx 测试、`summary.ts` 既已是 Card 2.0）与副服务器 `deploy/main-watch/main_watch.py`，无遗漏与越界。
2. **D1 / D2 语义与状态**：Card JSON 2.0 原语（`schema: '2.0'`、`header.template`、`div/plain_text`、`column_set`、`hr`）与 `summary.ts` 线上验证子集一致，不用 `markdown` 防符号转义错乱；仅剥离末尾独立时间戳不伤句中诊断时间；Apyx 经 `beginPollBatch`/`flushPollBatch` 同步合批（零 `await` 重入风险），同轮砸盘 + 快照告警合并单卡且共享行情底栏仅出现一次，告警与恢复严格分卡，历史表逐条精简落盘。
3. **D3 失败路径与有界恢复**：`outbox` 混排自定义卡片与普通行保持严格 FIFO，畸形/超 16 KB `card_json` 在入队与出站两侧均降级为通用卡片不阻塞队列；Apyx 同批多状态规则入队失败时全部保持 `armed = true` 并进入有界退避重试；永续机会提醒 `opportunityReceipt: true` 与 `redirect: 'error'` 完整保留；主平台与 `main_watch.py` 均严格受 16 KB UTF-8 上限保护。
4. **D4 / D5 安全与回滚**：`src/service/feishu-card.ts` 零 `node:*` 依赖不污染 `web/` 构建产物；`redactDiagnostic` / `redactCardValue` 覆盖入队、出站与直发全部字符串叶子；`v0.207.0` 读新库回滚兼容已通过显式 SQL 测试核验。

## 二、问题与处理

| 轮次 | 级别 | 位置 | 摘要与处理 |
| --- | --- | --- | --- |
| 第 1 轮 | **P1** | `src/service/feishu-card.ts` | `classifyAlertTone` 未覆写 `恢复已拦截/恢复拦截` 导致接针拦截误判绿卡，多类实盘熔断/停机/ADL 漂移/测速异常落入蓝卡，且 `(!negRecovery && bodyCritical)` 逻辑反向压制正文严重级 → 已修复并补全部实盘标题回归断言 |
| 第 1 轮 | **P2** | `src/service/feishu-card.ts` | `perpetual_opp` 免责声明含「价差」先命中 `includes('价差')` 致灰色底栏分支不可达 → 已调换判断顺序并补断言 |
| 第 1 轮 | **P2** | `src/apyx/alerts.ts` | `buildApyxGroupCard` 省略提示 120 字节预留不足可能越过 16 KB → 已直接计入 `omittedNote` 试算并增去底栏与单条截断兜底，补 24 池 / 72 条超限回归测试 |
| 第 1 轮 | **P2** | `deploy/main-watch/main_watch.py` | `feishu_card` 缺 16 KB 体积上限保护，20 目标长报错可能持续被飞书拒收 → 已新增 `MAX_CARD_BYTES = 16 * 1024`、UTF-8 安全截断与按行省略，补边界测试 |
| 第 1 轮 | **P2** | `src/service/main.ts` / `test/feishu-card.test.ts` | 直发测试与 `marketAlertHooks.send` 缺少定向覆盖 → 已抽出 `buildDirectAlertPayload` 复用并补脱敏、回落与 `opportunityReceipt: true` 测试 |
| 第 1 轮 | **P3** | `src/service/feishu-card.ts` | `clampSingle` 极端高转义截断、`summary` 代理对安全截断与空白括号标题回落 → 已全部修复并补断言 |
| 第 2 轮 | **P3** | `src/service/feishu-card.ts` | `脱锚` 裸词会把正常启动进度 `【Apyx 脱锚执行已启动】` 染红，及末尾等价判断分支冗余 → 已收窄为 `脱锚(?!执行)`、精简分支并补断言 |
| 第 2 轮 | — | 增量复核 | **P0: 0，P1: 0，P2: 0**，满足合并门槛 |

## 三、验证证据

- **已运行**：
  - `pnpm check`（TypeScript 服务端 + `web/` 全量检查通过）
  - `pnpm build:web`（Vite 生产构建通过，零 `node:*` 污染）
  - `node --test --test-reporter=dot test/feishu-card.test.ts test/apyx-alerts.test.ts test/feishu-alerts.test.ts test/feishu-deposit.test.ts test/summary.test.ts test/monitor-alerts.test.ts test/options-iv.test.ts test/read-token-runtime.test.ts test/chain-arb-background.test.ts test/apyx.test.ts test/apyx-page.test.ts test/architecture.test.ts test/perpetual/alert-integration.test.mjs test/perpetual/perpetual-alerts.test.mjs`（全部通过）
  - `node --test --test-reporter=dot --test-name-pattern="服务配置|飞书通知|保证金告警|自定义卡片|出站|健康|服务告警" test/service.test.ts`（全部通过）
  - `python -I -B deploy/main-watch/test_main_watch.py`（25/25 通过）
- **未运行**：
  - 真实飞书群线上卡片目视渲染（按 `docs/live-results.md` 口径，不向生产群发测试消息；建议服务器更新后在 Apyx / 行情监控页点一次测试消息目视确认）
  - `test/service.test.ts` 中依赖 Linux 目录 `fsyncSync` 的 3 条服务进程启动用例（Windows 本机受 `EPERM` 限制，交由推送后的 Ubuntu CI 及 `platform-systemd` 验收）
