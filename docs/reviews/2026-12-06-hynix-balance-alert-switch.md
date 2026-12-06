# 海力士两腿名义平衡：失衡告警开关（v0.195.0）审查记录

- **日期**：2026-12-06
- **范围**：相对 `origin/main`（`1aa27568`，`v0.194.1`）的改动，涉及 `src/hynix/balance.ts`、`src/hynix/balance-store.ts`、`src/hynix/balance-alert.ts`、`src/hynix/market.ts`、`src/service/oil.ts`、`src/service/feishu-alerts.ts`、`web/src/oil-types.ts`、`web/src/hynix-balance.ts`、`web/src/HynixBalance.tsx`、`test/hynix-balance.test.ts`、`test/hynix-balance-service.test.ts`、`test/hynix-balance-page.test.ts`、`docs/hynix.md`、`docs/feishu-alerts.md`、`docs/frontend.md`。
- **等级与审查方式**：**R2（中风险）** — 涉及海力士两腿失衡告警的持久化开关（`hynix.sqlite` 无迁移新增 `balance-alert` 键）、后台检测状态重置与快切竞态处理、`POST /api/hynix/balance/settings` 增量更新语义、以及前端标题栏开关与 L089 迟到轮询保护；不触及实盘下单、调平执行状态机、凭据鉴权、主库结构、配置文件或安装脚本。执行了一路独立只读子代理审查，审查提出的 P2 测试缺口已同批补齐并验证通过。
- **回滚版本**：`v0.194.1`（`sudo bash install.sh --version v0.194.1`，无需改动配置或清理库；`hynix.sqlite` 版本仍为 1，`key = 'balance'` 严格保留旧版三字段，`key = 'balance-alert'` 由旧版自动忽略）。

## 审查结论

最终状态：**P0 = 0，P1 = 0，P2 = 0（1 项测试缺口已同批补齐），P3 = 1（维持原面板紧凑设计）**，满足 R2 合并门槛。

### 已核实维度（D1–D7）

- **意图与范围**：15 个改动文件聚焦本次功能，无无关夹带；已核对关联路径（`src/service/main.ts`、`src/oil/module.ts`、`src/hynix/execution-policy.ts`、`src/read-token.ts`、`tools/mcp/readonly.ts`、`src/control/main.ts`），手动调平、只读令牌与控制面转发均不受影响。
- **D1 数据与语义**：`parseBalanceSettingsPatch` 严格校验仅三阈值、仅开关与全量四字段并拒绝空对象、部分阈值、非布尔开关及多余字段；`key = 'balance'` 保持三字段、`key = 'balance-alert'` 单独存储并在损坏时 fail-safe 默认开启且与阈值损坏独立维护；关闭告警不影响页面读数、档位与手动调平。
- **D2 状态与时效（L049 / L089 / L091）**：后端关闭时立即清空 `states` 与 `failures` 并跳过 `balanceView`，通过 `alertEpoch` 防止相邻两轮持仓读取之间“关→开”残留旧状态（不补发陈旧恢复通知、重开须重新走满 60 秒观察期）；前端经 `effectiveAlertEnabled` + `onSaved()` 立即刷新防迟到旧轮询回翻，阈值草稿与开关解耦互不覆盖，`alertBusyRef` + `dialog.isAlive()` 防连点与卸载态更新。
- **D3 失败路径**：`hynix.sqlite` 打不开或表结构不符时降级默认开启并拒绝保存（503）；双键写盘包裹在 `BEGIN IMMEDIATE / COMMIT / ROLLBACK` 中，仅提交后更新内存与 `alertEpoch`，失败回滚为 503 且不留悬挂事务；前端失败时不设覆盖并刷新对齐。
- **D4 安全与边界**：沿用现有会话鉴权（401）、`x-pa-executor: 1` + `application/json`（403）与 16 KiB 请求体上限（413）；日志与响应无敏感字段泄露；零内联 `style=`，严格遵守 CSP。
- **D5–D7 验证与文档**：`docs/hynix.md`、`docs/feishu-alerts.md`、`docs/frontend.md` 已同步回填实际做法、验收证据与回滚版本 `v0.194.0`。

### 问题与处理

| 级别 | 位置 | 问题摘要 | 处理 |
| --- | --- | --- | --- |
| P2 | `src/hynix/balance-store.ts`、`src/service/oil.ts`、`src/hynix/balance-alert.ts`、`test/hynix-balance-service.test.ts` | 缺少已打开库双键事务写盘失败回滚（503 且内存/`alertEpoch`/磁盘一致）、四字段 HTTP 全量落盘、以及“关→开”清空 `failures` 10 分钟节流窗的测试覆盖 | 已同批补齐于 `test/hynix-balance-service.test.ts` 并通过验证 |
| P3 | `web/src/HynixBalance.tsx` | 设置库异常或 `balance-alert` 损坏时，错误提示仅渲染在默认折叠的「阈值设置」内部，标题栏置灰按钮仅靠 `title` 提示 | 暂维持现状（保持面板顶部紧凑，折叠区展开可见完整原因，且损坏时 fail-safe 默认开启并记日志） |

## 已运行与未运行

- **已运行（本机 Windows）**：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - 单元测试：`test/hynix-balance.test.ts`、`test/hynix-balance-service.test.ts`、`test/hynix-balance-page.test.ts`、`test/hynix.test.ts`、`test/hynix-rebalance.test.ts`、`test/feishu-alerts.test.ts`、`test/module-routes.test.ts`、`test/trading-module-http.test.ts`（全部通过）
  - 替身后端浏览器验收（`node scripts/dev-hynix.ts --port 4732`，1280×900 与 390×844）：默认开启态、关闭弹窗取消与确认、关闭态琥珀色提醒条与折叠区摘要同步、刷新持久化、未保存阈值草稿期间切换开关不丢草稿、保存阈值不覆盖关闭态、一键重开、单腿行与调平按钮不受影响、零内联 `style=`、零 console/pageerror/CSP 报错、双宽度均无横向溢出。
- **未运行（交由 Linux CI 验证）**：
  - 本机 Windows 上因目录 `fsync` 平台差异跳过的 `test/oil.test.ts` / `test/service.test.ts` `startService` 服务进程用例与 `deploy/test-install.sh`（由主线推送触发的 GitHub Actions Linux CI 覆盖）；真实交易所账户上的线上运行验证。
