# DEX 价差逐笔录制按币种开关 R3 审查记录

2026-12-03，R3（改动 DEX 进程里唯一写 `ticks.sqlite` 的录制编排、`varlighter.sqlite` 里持久化的 `tickRecording` 配置结构，以及与实盘共用连接和名额的 Lighter 盘口订阅分配）。基线 `0b9600c`（`v0.163.1`），目标版本 `v0.164.0`，回滚版本 `v0.163.1`。设计、影响面与回滚见 [dexspread.md](../dexspread.md) 第 50 节。

- **服务**：`src/varlighter/recorder.ts`、`src/varlighter/recording.ts`、`src/varlighter/engine.ts`、`src/varlighter/views.ts`、`src/varlighter/feeds.ts`（仅注释）、`tools/mcp/readonly.ts`（工具说明）
- **页面**：`web/src/varlighter/RecordingPanel.tsx`、`web/src/varlighter/varlighter-form.ts`、`web/src/varlighter/VarLighterPage.tsx`、`web/src/styles.css`
- **测试与文档**：`test/dex-ticks.test.ts`、`web/test/varlighter-form.test.mjs`、`docs/dexspread.md`、`docs/frontend.md`、`docs/live-results.md`、本记录

审查方式：两轮，每轮新开一个只读子代理（`r3-reviewer`），只给固定的差异范围、`docs/code-review.md` 与待核查重点，不给作者的结论；第 2 轮另给第 1 轮的问题清单要求逐条独立核对。两轮均无 P0、P1。

| 轮次与级别 | 问题 | 处理 |
| --- | --- | --- |
| 第 1 轮 P2 | Lighter 没排上盘口名额的腿改用全市场行情（比盘口晚 0.3 到 9 秒），与逐笔行同表无标记、切换不留断点，文案只写「约每秒一档」 | 已修：切换时给该腿写断点；页面、文档、MCP 说明改为「全市场行情（滞后数秒）」并说明不宜与逐笔腿直接比价差 |
| 第 1 轮 P2 | 名单迁移写库失败后，带 `symbols` 的请求会以空名单为底落库，丢掉升级时在录的币种 | 已修：名单未落库时回 `503 recording_list_unsaved`；有测试 |
| 第 1 轮 P2 | 迁移写库失败后每次订阅重排都重试写事务，没有退避 | 已修：失败后 30 秒内按算出的名单录、不再写；有测试 |
| 第 1 轮 P2 | 失败场景与边界测试不足 | 已补：迁移失败与退避、总开关关着升级、剥头皮键取 Entropy 代码、移出前先录到的断言、口径切换的断点顺序。**登记**：实盘新启用配对把名单币种挤出名额的动态过程没有引擎级自动化测试（静态的「实盘占着名额」有），列入 [live-results.md](../live-results.md) 待实测 |
| 第 1 轮 P2 | 提交信息不合第 6 节格式、回滚版本过时、缺审查记录 | 已修：分支压成一个符合格式的提交；本记录 |
| 第 1 轮 P2 | 不属于任何配对的名单币种没有写明的读取入口，MCP 说明里 Var 的表述过时 | 已在第 50.1 节写明读法（拼一个两腿场所不同的配对键）并更新 MCP 说明；按币种直接读取的接口**登记**为本次不做 |
| 第 1 轮 P3 | 文档保留期写成 30 天、禁用条件与实现不符、`mode` 不反映总开关、`venueLegs` 含未连场所、`resync` 抛错回 500、过时注释、回滚后再升级的说明 | 已改文档与注释；`resync` 包了 try/catch 并回退到 `syncLegs`；`mode` 与 `venueLegs` 的含义写进文档与 MCP 说明 |
| 第 1 轮 P3 | Hyperliquid 订阅里录制市场排在剥头皮目标之前 | **登记**：订阅集合是无序合并，数量以场所目录为界，不改 |
| 第 2 轮 P2 | 退订盘口时行情流同步推来的那条全市场行情价落在断点之前 | 已修：引擎在改订阅之前先调 `recording.depthChanging` 标断点；有测试断言行序 |
| 第 2 轮 P2 | 口径切换的断点没有自动化测试 | 已补单测（事先通知与 `syncLegs` 自行发现两条路径） |
| 第 2 轮 P2 | 升级后自动多订的 Lighter 盘口对实盘事件循环的负载未测量 | **登记**：写进第 50.4 节（含缓解手段：关场所录制开关或移出币种）与 live-results 待实测 |
| 第 2 轮 P3 | 迁移持续失败时页面看不出原因；重试按当时的启用配对重算；规格不一致的跳过在启动时基本不生效；`tick` 表示已订阅而非盘口已同步；两处过时注释 | 文档第 50.1、50.2、50.4 节写明；注释已改；页面提示**登记**为不做 |

审查中核实无问题的要点：实盘腿的选择、顺序与 `runtime.depth` 的读者（深度读取、缩量、`too_many` 校验）不受名单影响，录制多订的市场只进 `tickIds`；`tickIds` 与 `setDepthMarkets` 入参同源，流关闭时清空；`update()` 到落库全同步，名单与事件同一事务；Var 订阅编号与源时间游标逻辑未动（L214）；旧版忽略 `symbols`、`ticks.sqlite` 结构未变，回滚说法成立；页面三类写入共用一把串行锁，前后端校验一致，无内联样式。

已运行：

- `pnpm check`（零错误，每轮修复后重跑）；`pnpm build:web`（成功）。
- 浏览器：`node scripts/dev-varlighter.ts --port 4746` 替身，1280 与 390 宽度，见 [frontend.md](../frontend.md)《DEX 价差页》；第 1 轮修复只改了徽章与提示文案，未再截图。
- GitHub Actions 分支 CI：第 1 轮修复后的 `0a0aefc` 全部通过（运行 `47096422110`，8 片单元测试、8 部分安装测试、watch、lint）；第 2 轮修复后的分支头 `cf81349`（与合入提交内容相同，合入前压成一个提交）全部通过（运行 `47098230797`）。更早一次运行 `47094577485` 有两处失败：本批一条沿用旧行为的断言（已按新行为改），以及主线 `v0.163.0` 自带、已由 `v0.163.1` 修复的 `asset-shared-variational` 用例。

未运行与限制：

- 本机是 Windows，不跑 `pnpm test`，测试只在 Linux CI 执行。
- 真实服务器上的名单迁移、写入量、Lighter 盘口多订后的负载、动态降级与断点，均未实测，登记在 [live-results.md](../live-results.md)。
