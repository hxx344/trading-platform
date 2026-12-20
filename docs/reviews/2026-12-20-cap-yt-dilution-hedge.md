# Cap YT 建议对冲：固定目标全网 YT 稀释情景（R2）

## 范围与回退

基于主线基线 `v0.341.1`（`b646c399`；首轮功能基线 `b0790c8d` 与修复提交 `036b1d93` 原基于 `v0.341.0` / `aafa6472`，变基至 `b646c399` 后对应 `85447531`、`f7d892e5`，中间主线提交仅涉及 `analytics` 未触及 `cap-yt`），本审查记录与文档基线同步见随后提交。

- 共享常量与纯计算：`src/cap-yt/model.ts`（仅导出既有常量 `CAP_YT_DILUTION_SCENARIOS` 与类型 `CapYtDilutionPresetId`）、`web/src/cap-yt/cap-yt-hedge-plan.ts`。
- 页面交互与样式：`web/src/cap-yt/CapYtHedgePlanPanel.tsx`、`web/src/cap-yt/CapYtPage.tsx`、`web/src/cap-yt/cap-yt.css`。
- 测试与文档：`web/test/cap-yt-hedge-plan.test.mjs`、`web/browser/cap-yt.test.mjs`、`docs/cap-yt.md`《建议对冲固定目标全网 YT 稀释情景》。

等级 **R2**：纯前端测算与页面参数增强，不改后端 HTTP 接口、SQLite 表结构、配置文件、凭据或实盘下单链路；稀释口径或边界门控出错会静默给出错误建议空单、进度 `s` 或保证金测算。行为变化：「建议对冲」面板新增全网 YT 稀释情景选择（默认 `当前规模`，支持 `25M / 35M / 50M / 60M / 65M 扩容` 预设与自定义百万 YT），与收益情景矩阵同口径联动预期总奖励、进度 `s`、今日建议空单、日期对冲节奏表、时间 × 价格双维度表、币价压力表与顶部 KPI #4 / 对冲页签徽标，并提供醒目提示条与一键恢复当前规模。回滚版本 **`v0.341.1`**（`b646c399`，已核对正式版含 8 项附件），无需配置或数据迁移，旧版自动忽略 `localStorage`（`tp-capyt-hedge-plan`）新增的 `dilution`、`customYtM` 字段。

## 独立审查

### 首轮（独立只读子代理，范围 `aafa6472..b0790c8d`）

结论：**P0：0，P1：0，P2：2，P3：3**，核心数学口径、草稿兼容、R3 时效保护与零首屏增量均核实无误。

已核实无误的核心项：
- `stressPoint` 在 `m = 1` 时与 `src/cap-yt/model.ts` 情景矩阵同口径（达 `65M` 或已扩容采用 `Math.max(expandedPoolCap, currentPoolCap)`，未扩容采用 `Math.max(basePoolCap, currentPoolCap)`，已扩容不缩池，到期未来奖励归零）；`targetYtTotal < myYt` 由 `validateCapYtDilutionTarget` 与 `buildCapYtHedgePlan` 双重拦截返回 `null`；
- `expiry`、`pump`（含扩容前临界点 `worstPumpMultiple` 与 `k×` 不反亏）、三张子表与顶部 KPI #4 / 对冲页签徽标同源一致；
- `localStorage` 旧草稿平滑升级与非法输入兜底完整；快照未就绪、空钱包、价格失效、自动持仓过期或本地库降级时即使选中固定稀释档仍严格隐藏方案、提示条与顶部徽标；
- 零内联 `style=`、零 `<script>`、零 `!important`，新增 CSS 全用 `tokens.css` 令牌，首屏 `index` 分块零污染，`docs/cap-yt.md` 与回滚版本一致。

问题与处理：
1. `[P2]` `web/src/cap-yt/CapYtPage.tsx:1040`：`currentYtTotal` 未经 `hedgeReady` 门控，在 503 降级保留旧快照时下拉首项会继续显示旧规模且切换自定义时预填陈旧值。**已修复**（`036b1d93`）：新增 `hedgeCurrentYtTotal = hedgeReady && hedgeInput ? hedgeInput.ytTotal : null` 与 `hedgeCapPrice` 同口径门控，并在 503 浏览器用例中补充回归断言。
2. `[P2]` `web/browser/cap-yt.test.mjs`、`web/test/cap-yt-hedge-plan.test.mjs`：测试缺少 `rateOnly`/`stale` 下 `.capyt-dilution-bar` count=0 显式断言、空钱包态选 `50m` 回归以及 `buildCapYtHedgeGrid` 稀释基准单测。**已修复**（`036b1d93`）：三处缺口均已补齐并通过运行。
3. `[P3]` `web/src/cap-yt/cap-yt-hedge-plan.ts`、`CapYtHedgePlanPanel.tsx`：相近数值（差 `< 5,000 YT`）报错小数位相同导致提示不够清晰，且首次切自定义按 `toFixed(2)` 向下舍入。**已修复**（`036b1d93`）：报错文本相同时自动升至 4/6 位小数消歧并补单测，预填改为 `Math.ceil(seedYt / 10_000) / 100`。
4. `[P3]` `web/src/cap-yt/cap-yt-hedge-plan.ts`：`buildCapYtHedgeGrid` / `buildCapYtExpirySchedule` JSDoc 注释未同步所选全网规模措辞。**已修复**（`036b1d93`）。
5. `[P3]` `web/src/cap-yt/CapYtPage.tsx`：`hedgeDilutionTitle` 池规模格式化与面板统一。**已修复**（`036b1d93`）：统一使用 `formatCapYtScaleM`。

### 增量复审（独立只读子代理，轻量档，范围 `b0790c8d..036b1d93`）

结论：**P0：0，P1：0，P2：0，P3：0**，无需升级深审；首轮 2 条 P2 与 3 条 P3 全部核实闭环且无回归。

## 验证

- 已运行（Windows 原生，变基至 `v0.341.1` / `b646c399` 后的最新提交 `f7d892e5` 上实测）：
  - `pnpm check`（通过）
  - `node --test web/test/cap-yt-hedge-plan.test.mjs test/cap-yt.test.ts web/test/cap-yt-form.test.mjs`（全部通过；含此前 `cap-yt-hedge-plan` + `cap-yt` 45 项与表单测试）
  - `pnpm build:web`（通过，生产包构建无报错，首屏 `index` 分块零污染）
  - `node --test web/browser/cap-yt.test.mjs`（4/4 通过：桌面 `1280×800` 预设 50M/65M 扩容、自定义校验与 `< myYt` 拦截、刷新持久化、恢复当前规模、R3 失效与 `50m` 下 `.capyt-dilution-bar` 清零；移动端 `390×844` 含自定义 40M 提示条及空钱包选 `50m` 均横向溢出 ≤ 1px、零内联样式、零非预期控制台或 4xx/5xx；503 降级态下 `currentYtTotal` 门控与不预填旧值；L089 写操作防重入）
  - `git diff --cached --check`（通过）
- 未运行：真实账户与实盘数据验收（按替身数据验证）；`test/web.test.ts` 中 Windows 普通用户 `symlink` 权限用例及完整 Linux CI（由正式发布主线 CI 门禁把关）。
