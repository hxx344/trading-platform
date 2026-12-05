# 原生跨所套利页面重排（v0.183.0）审查记录

- **日期**：2026-12-06
- **范围**：工作树分支 `droid/optimize-native-cross` 相对 `origin/main`（`b6b7cba`，`v0.182.0`）的改动：`web/src/NativeSpreadPage.tsx`、`web/src/styles.css`、`docs/frontend.md`、`docs/native-spread.md`。
- **等级与审查方式**：**R2（页面重排）**。只调整 `#/native-spread` 的区块顺序与样式，不改接口、表单到请求的转换、预览、确认与请求编号逻辑。作者自审加一路独立只读子代理审查，修复后由作者在浏览器复验两处 P2。
- **回滚版本**：`v0.182.0`（`sudo bash install.sh --version v0.182.0`，不涉及配置与数据）。

## 审查结论

最终状态：**P0 = 0，P1 = 0，P2 = 0（2 条已修复）**，满足 R2 合并门槛。

### 已核实

- 概览条从「执行账户资产」拆出后，汇总四格的显示条件、账户明细表、未绑定提示与口径说明都没有丢；`Ticket` 与 `NativeSpreadDetails` 在树中的位置固定，账户数据到达前后不会重新挂载，预览与待核对请求的状态保留。
- `panelRef`、`quantityInputRef` 仍挂在委托面板与数量框上，「带入平仓」后的滚动与聚焦照旧；表单字段、提交条件、`fieldset disabled` 与各提示文字齐全；互换按钮保留 `title` 并有 `aria-label`。
- 容器查询的容器与被查询元素关系正确；`.ns-kpi-grid`、`.ns-legs-grid`、`.ns-depth-grid`、`.ns-kv-grid`、`.native-summary-grid` 只在本页使用，`.trading-funding-coverage` 的新规则都带 `.native-coverage`，不影响原油页；被删除的 `.ns-swap-wrap` 没有别处引用。
- 没有内联 `style=`，新增颜色与圆角都用设计令牌；文档里的阈值与类名和代码一致。

### 问题与处理

| 级别 | 位置 | 问题摘要 | 处理 |
| --- | --- | --- | --- |
| P2 | `web/src/styles.css`（`.ns-ticket fieldset>[role="status"]`） | 选择器同时命中跨币结算提醒 `p.ns-settlement-note`，把警告色文字改成了次要文字色并多出上边距 | 已修复：收窄为 `fieldset>span[role="status"]`；浏览器复验提醒文字为 `--warning`（`rgb(240, 176, 63)`） |
| P2 | `web/src/styles.css`（`.ns-workspace>.ns-ticket` 吸顶） | `top:12px` 没有扣掉同样吸顶的顶栏（`--topbar-height` 50px），滚动后委托面板标题与「实盘 / 模拟」徽标被顶栏盖住 | 已修复：`top:calc(var(--topbar-height) + 12px)`，`max-height` 同步扣除；浏览器复验滚动 700px 后面板顶边在 62px，顶栏底边在 50px |
| P3 | `web/src/styles.css` | 新规则的间距与宽度写成 px 数值 | 不改：同一小节已有的 `ns-*` 规则都是这种写法，保持一致 |
| P3 | `web/src/styles.css`、`docs/frontend.md` | 删除规则后留下空行；新小节后缺空行 | 已修复 |

## 已运行

- `pnpm check`、`pnpm build:web`（修复后重跑，通过）。
- 定向测试 `test/native-spread*.test.ts`、`test/architecture.test.ts`、`test/workspace-nav.test.ts`：145 项，143 通过，2 跳过，0 失败（修复两处 CSS 之前运行，之后只改了样式与文档）。
- 浏览器（无头 Chrome，`scripts/dev-monitor.ts --seed-native --port 4749` 与 `scripts/dev-var-screener.ts --port 4735`，`1280×800` 与 `390×844`）：结果见 [frontend.md](../frontend.md)《原生跨所套利：页面重排为交易工作区》。

## 未运行

- 完整 `pnpm test`、安装测试与 systemd 验收（本次只改页面与文档，由主线 CI 运行）。
- 真实服务与真实账户上的页面（只在替身后端验证）。
- 「确定发送」之后的任务进度展示（确认逻辑与任务区块未改，本次没有重走）。
