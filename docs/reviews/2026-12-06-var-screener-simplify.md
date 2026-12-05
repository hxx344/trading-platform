# R2 独立代码审查记录：Var 标的筛选页面精简

- **日期**：2026-12-06
- **版本与回滚基线**：`v0.184.1`（回滚版本 `v0.184.0`，执行 `sudo bash install.sh --version v0.184.0`，无配置与数据库迁移）
- **风险等级**：R2（页面重排；只改展示，不改接口、筛选与排序逻辑、轮询和关注列表同步）
- **改动范围**：`web/src/VarScreenerPage.tsx`、`web/src/var-screener.ts`、`web/src/styles.css`、`test/var-screener-page.test.ts`、`docs/var-screener.md`、`docs/frontend.md`

## 一、独立审查结论（只读子代理，对照 `docs/code-review.md` D1–D7）

- **结论**：`P0 = 0`、`P1 = 0`、`P2 = 1`、`P3 = 5`。P2 与 5 条 P3 已在同批修复，修复由作者自验（类型检查、单测、构建与双视口浏览器复验），未再开第二轮独立审查。

### 已核实的正确项

1. 19 个筛选条件全部可达：常显 7 个，折叠区 12 个，与 `ADVANCED_FILTER_KEYS` 完全一致。
2. `updateFilters`、`resetFilters` 与持久化没有改动；排序下拉 9 项与 8 个表头排序按钮行为不变。
3. 表头 10 列与展开行 `colSpan` 一致；展开历史面板、「跨所」跳转、恢复默认、显示全部均保留。
4. `休市`、`报价较旧`、`已反转` 与缺项 `≥` 标注仍在主行；他所各所费率在展开明细中可见。
5. 行组件 `memo` 的 props 与 hooks 顺序稳定；删除的样式类已无引用；新样式只用设计令牌，无内联 `style=`。

### 问题清单与处置

| 级别 | 位置 | 摘要 | 处置 |
| --- | --- | --- | --- |
| P2 | `web/src/var-screener.ts`、`web/src/VarScreenerPage.tsx` | 五项数据源都未就绪，或首轮统计未到且页面拉取失败时，汇总胶囊仍显示绿色「数据正常」 | 已修复：统计与开休市标为必备数据源，未就绪时显示灰色「等待数据」；首轮统计未到时拉取失败或离线计入异常；补单测 |
| P3 | `web/src/VarScreenerPage.tsx` | 标的全名从页面消失 | 已修复：代号悬停显示全名 |
| P3 | `web/src/VarScreenerPage.tsx` | 实时价「订阅中」状态不可见；实时价圆点与开市圆点同形同色 | 已修复：悬停提示补「订阅中」，实时价改用独立的方形强调色标记并带 `role="img"` |
| P3 | `web/src/VarScreenerPage.tsx` | 样本不足时稳定度的对比交易所不可见 | 已修复：悬停提示始终带交易所与样本数 |
| P3 | `web/src/styles.css` | `.var-live-tag*` 成为死规则 | 已修复：删除 |
| P3 | `web/src/VarScreenerPage.tsx`、`web/src/styles.css` | `aria-controls` 在折叠时指向不存在的元素；汇总胶囊字号被 `font:inherit` 覆盖 | 已修复：仅展开时设置 `aria-controls`；改为 `font-family:inherit`（实测 13px，与展开列表一致） |

## 二、验证汇总

### 已运行（Windows 本机，均为修复后）

- `pnpm check` 通过；`pnpm build:web` 通过。
- `node --test test/var-screener.test.ts test/var-screener-page.test.ts web/test/native-spread-form.test.mjs`：40 项全部通过。
- 本地替身（`node scripts/dev-var-screener.ts --port 4735`）无头 Chrome 双视口：
  - `1280×800`：表宽 `1008px` 等于容器宽，10 列无横向滚动；整页无横向溢出。
  - `390×844`：整页宽 `380px` 无横向溢出，表格在自身框内滚动，KPI 为 2×2。
  - 两视口 `0` 个内联 `[style]`、`0` 页面错误、控制台无输出。
- 交互（`1280×800`，P2/P3 修复前执行）：展开健康明细见五项状态；更多筛选里切 `Base` 与回本 `3天` 后按钮显示「已设 2 项」；按点差回本排序；展开 `ALT1` 见 5 所卡片与历史曲线；恢复默认后回到 8 行、默认排序、明细收起。

### 未运行

- 全套 `pnpm test` 与 Linux 安装、systemd 验收交由 GitHub Actions。
- 未在真实服务器数据（约 600 个标的、更长的代号与数值）上查看列宽；届时表格若超宽会在自身框内横向滚动。
