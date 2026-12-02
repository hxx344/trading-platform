# 飞书告警开关审查

2026-12-03，R2（通知：新增系统工作区「飞书告警」页 `#/feishu-alerts` 与 `GET/POST /api/feishu-alerts`，把此前没有任何页面设置的飞书告警按 28 个类别做成开关；关闭的类别不进发件箱、只写日志，去重键、事件游标与保证金告警状态照常推进，重新开启不补发；设置存 `notify.sqlite` 新表 `alert_switches`，只加不改；不改下单、划转、ADL、凭据与部署）。基线 `5f8f1ae`（`v0.153.0`），目标发布 `v0.154.0`，回滚版本 **`v0.153.0`**（旧版本不读新表，回退后所有告警恢复发送，无需改配置或数据）。

范围（相对 `5f8f1ae`，工作区差异）：

- 服务端：`src/service/feishu-alerts.ts`（新）、`src/service/feishu.ts`、`src/service/main.ts`、`src/http.ts`、`scripts/dev-monitor.ts`
- 页面：`web/src/FeishuAlertsPage.tsx`（新）、`web/src/feishu-alerts-form.ts`（新）、`web/src/{App.tsx,route-parse.ts,workspace-nav.ts,styles.css}`
- 测试与文档：`test/feishu-alerts.test.ts`（新）、`test/{service,workspace-nav}.test.ts`、[feishu-alerts.md](../feishu-alerts.md)、[frontend.md](../frontend.md)、[plan.md](../plan.md)、[hynix.md](../hynix.md)、`README.md`、本记录

审查方式：作者自审 + 一轮独立只读审查（新开隔离的只读子代理，只给差异范围、`docs/code-review.md`、`docs/feishu-alerts.md` 与待核查重点）。结论：1 个 P1、1 个 P3，均已修复并补测试；修复后 **0 P0 / 0 P1 / 0 P2 / 0 P3**。修复只收窄“进度”类的匹配（更多消息留在异常类），由作者用新增用例复核，没有再开第二轮独立审查。

| 级别 | 问题 | 处理 |
| --- | --- | --- |
| P1 | `optionsCategory` 把所有“结束：已完成”归到「期权进度」。期权腿全部成交而 BTC 永续对冲单部分成交、没有成交、未下单，或平仓后开仓时的永续仓位仍在时，任务同样是“已完成”，消息带“请手动补齐 / 请手动处理”。用户关掉不带确认的「期权进度」后，这些要人工处理敞口的提醒只进日志 | **已修**：“已完成”只在后面没有内容，或对冲单全部成交且不带说明时算进度；其余（含带错误说明的“已完成”）归「期权异常」。`test/feishu-alerts.test.ts` 用 `hedgeText` 的真实文案覆盖 filled、partial、unfilled、not_sent、skipped、pending、sending、unknown、带说明的 filled 与平仓保留永续的提示；类别说明与文档同步 |
| P3 | 「CrossEx 执行锁已恢复」归在进度类，但消息要求“核对订单后再操作” | **已修**：移到「CrossEx 异常」，测试、类别说明与文档同步 |

独立审查确认无误的内容：

- **关闭后的状态推进**：`insert` 在入队前判断开关，关闭时只写日志；事件告警的 once / repeats 键在此之前已写入，事件游标在同一事务照常更新；保证金告警在关闭时仍视为已排队，`sentAt` 与恢复计数照常推进；海力士两腿失衡、health-watch、期权、CrossEx、Ondo、自动规则都以“调用没有抛错”为已发送。没有“重新开启后补发旧消息”或“游标卡住”的路径。
- **归类**：`eventMessage` 的每个事件都登记在 `EVENT_CATEGORIES`（测试自动校验），未登记的兜底 `service-fault`；任务只有已确认、完成、已停止且读得到详情才算进度，其余归 `job-fault`；带结果未知减仓单的 ADL 完成归 `adl-fault`；`main.ts` 的全部发送点都带了类别，不带类别的只有行情告警与连接测试、链上折价提醒、定时摘要和开关修改通知，与设计一致。
- **签名变化**：`describeEvent` 只多了 `category` 字段，`notify` / `notifyOnce` 的新参数可选，现有调用方与测试不受影响。
- **设置库**：与通知器同文件的独立连接（WAL、`busy_timeout=2000`），保存是单条自动提交的 UPSERT；启动失败各分支与正常停止都关闭连接；输入校验完整；v0.153.0 不读这张表。
- **接口**：非 GET 请求须带页面请求标记（401 / 403 有测试）；只读令牌对 POST 一律 403，GET 不在白名单；路由精确匹配，不遮挡别的路由。
- **页面**：没有内联 style，写操作走 `api.ts`，纯逻辑在 `feishu-alerts-form.ts`，路由三处登记；并发点击、确认框取消、刷新失败时的状态正确。

已运行（Windows 本机，最后一次代码修改之后）：

- `pnpm check`（退出码 0）。
- `node --test test/feishu-alerts.test.ts test/workspace-nav.test.ts`：11 / 11 通过。
- `pnpm build:web`（最后一次页面与样式修改之后，退出码 0）。
- 浏览器（`node scripts/dev-monitor.ts`，替身数据，宽 399px）：`#/feishu-alerts` 列出 8 个分组 28 类；关闭「海力士调平任务进度」立即保存并显示最近修改时间与“当前关闭了 1 类通知”；关闭「海力士两腿失衡」先弹确认框，取消后开关不变，确认后关闭并提示其中 1 类属于资金与安全；替身飞书收到【飞书告警设置】通知；页面与各表格横向溢出为 0，控制台与页面错误为空。

修复 P1、P3 之前运行、之后没有重跑的：

- 引用 `feishu.ts`、`main.ts`、`http.ts`、导航与路由的 70 个测试文件逐个运行：52 个通过；18 个失败的文件在基线 `5f8f1ae` 的临时工作树上逐个对照，失败的用例完全相同（符号链接、`fsync`、600 权限位、仅 Linux 的进程锁等 Windows 限制），没有本次改动新增的失败。

未运行：

- `pnpm test` 全量（Windows 本机约 15 分钟无输出后中止，按仓库约定以 Ubuntu CI 为准）。`test/service.test.ts` 里新增的 `/api/feishu-alerts` 断言所在用例在 Windows 上启动服务即失败（`fsync` EPERM，基线相同），接口的 401 / 403 / 400 / 保存读回只由 CI 验证；本机只经浏览器预览走过读取与保存。
- 1280px 宽度的浏览器验证（内置浏览器窗格宽度固定，无法调整）；宽屏布局是通用的面板与数据表。
- `bash deploy/test-install.sh` 与真实 systemd 验收（本次没有改安装与进程边界）。
- 真实飞书机器人上的关闭、恢复与【飞书告警设置】通知的送达（须用户当次授权）。
