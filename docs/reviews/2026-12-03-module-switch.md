# 设置页模块开关 R3 审查记录

2026-12-03，R3（root 导入助手改写 `config.json`、服务重启、部署激活；可关闭的模块里有下单用的执行账户）。两轮审查基于 `5f8f1ae`（`v0.153.0`），合入前同步 `origin/main`（`7a7d305`，`v0.154.0`），目标版本 `v0.155.0`，回滚版本 `v0.152.1`（`sudo bash install.sh --version v0.152.1`；v0.154.0 与 v0.154.1 仅有标签、对应发布未成功，v0.152.1 是实际可下载的最近旧版；另需按 README 回退表处理跨过版本的既有事项。**回退前先在设置页把关闭的模块全部开启，或手工删掉 `config.json` 的 `disabledModules`**，旧版本不认识这个键）。方案与边界见 [module-switch.md](../module-switch.md)。范围：

- **服务与助手**：`src/service/config.ts`、`src/service/module-switch.ts`、`src/service/module-guard.ts`、`src/service/import-channel.ts`、`src/service/import-helper.ts`、`src/service/main.ts`、`src/service/oil.ts`
- **页面**：`web/src/ModuleSwitches.tsx`、`web/src/module-switch-form.ts`、`web/src/import-request.ts`、`web/src/ImportPanel.tsx`、`web/src/SettingsPage.tsx`、`web/src/types.ts`、`web/src/styles.css`
- **预览、测试与文档**：`scripts/dev-settings.ts`、`test/module-switch.test.ts`、`test/service.test.ts`、`AGENTS.md`、`README.md`、`docs/module-switch.md`、`docs/module-import.md`、`docs/frontend.md`、本记录

审查方式：第 1 轮两路独立只读子代理并行（一路看 root 助手、配置与失败恢复，一路看服务进程、交易状态与页面），只给差异范围、`docs/code-review.md` 与待核查重点；第 2 轮新开一个只读子代理复核修复增量。第 1 轮 P0 = 0、P1 = 1、P2 = 5、P3 = 6；第 2 轮 **P0 = 0、P1 = 0、P2 = 0**，新增 P3 = 1，已修。

| 轮次与级别 | 问题 | 处理 |
| --- | --- | --- |
| 第 1 轮 P1 | 关闭「执行账户」只看 `executor.unfinished()`，没拦住待人工处理（`attention`）、仍占合约锁的任务；关闭后确认、认领、强制释放的入口也没了（L205） | 已修：`oil.ts` 新增 `heldAttentionJobs`（`locks` 连 `jobs`，`status='attention'`），探测计入拒绝原因；补测试；第 2 轮核对表结构、删锁路径后关闭 |
| 第 1 轮 P2 | 期权 `running()`、CrossEx `runtime()` 为空（启动失败在重试）时被当成空闲 | 已修：已配置但未启动成功时按「无法确认」拒绝，提示启动后再关或手工编辑；第 2 轮核对三种取值与启动窗口后关闭 |
| 第 1 轮 P2 | 给已关闭的模块再导入，结果写「已生效」，预览写「已启用」 | 已修：结果改为「已写入，但该模块在设置页「模块开关」里是关闭的，开启后生效」，预览写「已配置（在「模块开关」里关闭）」 |
| 第 1 轮 P2 | 中断恢复的测试用手写的撤销记录，没测到助手真实写出的记录 | 已修：测试让重启抛错模拟中断，用助手自己写的记录恢复，断言密钥文件不变、应答为模块开关 |
| 第 1 轮 P2 | `moduleProbes` 读各模块视图字段靠 `as` 断言，没有用真实视图构造的测试 | **登记**：两轮审查已逐个字段对照当前实现无误；只为新增的待人工处理计数补了测试。以后改这些视图时把断言换成源模块导出的类型 |
| 第 1 轮 P2 | 未结束的原生跨所规则不区分场所一律阻止关闭执行账户，只用 Var 的规则也算 | **登记**：偏保守、不产生错误结果，文档第 4 节已写明 |
| 第 1 轮 P3 | 撤销记录没有请求类型，模块开关被中断后的应答写成导入并带资产账本提示 | 已修：记录加 `kind: 'modules'`，恢复的应答与文案按它区分；导入路径文案逐字不变（第 2 轮对比差异确认） |
| 第 1 轮 P3 | 注释与文档称「密钥文件不读写」，实际撤销记录含密钥原文、恢复会按原文重写 | 已修：更正注释与文档第 5 节 |
| 第 1 轮 P3 | `secretsFile` 不在配置目录的部署，开关每次失败且提示不点明原因 | 已在文档第 5 节写明限制与备选方式 |
| 第 1 轮 P3 | 文档称 `disabledModules` 非空，解析器接受空列表 | 已改文档 |
| 第 1 轮 P3 | 样式用了硬编码间距、位置不在 `styles.css` 末尾 | 已修：改用 `--space-xs` 并移到末尾 |
| 第 1 轮 P3 | 按钮列表头为空，读屏读不出列名 | 已修：加 `visually-hidden` 的「操作」 |
| 第 2 轮 P3 | 配置不变的导入分支（只写账本、档位、token、持仓记录）对已关闭的模块仍写「下次读取即生效」 | 已修：同样改用「已写入，但该模块…是关闭的，开启后生效」 |

审查中核实无问题的要点：撤销记录的属主与权限（root、600）、每条失败路径按原字节恢复、交接目录写入方式不变（L201）；请求解析在服务与助手两侧是同一函数，未知键、`__proto__`、与导入内容混用都被拒绝；其他改写 `config.json` 的路径（导入、`--set-mev`、巡检配置）都保留 `disabledModules`，`install.sh` 不直接改写；控制面、行情服务、DEX 服务不读 `config.json`；`/api/import` 的会话鉴权与只读令牌限制不变，只读令牌读不到写接口；`activeConfig` 去掉配置块后各模块走「未配置」的同一条路径，页面文案里的影响说明与源码一致；`askHelper` 与导入面板原有逻辑等价；旧版本对 `disabledModules` 的配置检查失败与 README 回退表所述一致。

已运行：

- `pnpm check`（零错误，全部修复后重跑）。
- `pnpm build:web`（成功，同步 `v0.154.0` 后重跑）；`node deploy/component-digests.mjs .`（零报错，临时 `.sha256` 已清理，同步后重跑）。
- `node --test --test-reporter=spec test/module-switch.test.ts test/import-form.test.ts test/http.test.ts test/feishu-alerts.test.ts test/workspace-nav.test.ts`（同步 `v0.154.0` 后 43/43 通过；其中 `module-switch` 7 项）。
- 浏览器：`node scripts/dev-settings.ts --port 4736`，无头浏览器 1280 与 390 宽度，见 [module-switch.md](../module-switch.md) 第 6 节；审查修复改了表头与样式位置后在两种宽度复查过版式与溢出。
- GitHub Actions Linux CI（全套单元测试、`deploy/test-install.sh`、真实 systemd 验收）：见分支与主线的运行。

未运行与限制：

- 本机是 Windows 且禁用 WSL：`test/service.test.ts`（含本批新增断言）、`test/import-workbench.test.ts` 等依赖 Linux 语义的用例在本机改动前后同样失败（fsync EPERM 等 13 项，与基线一致），由 Linux CI 执行。
- 真实服务器上经 systemd `.path` 触发助手做一次模块开关未实测；助手的取件、身份、重启与恢复与导入共用，真实 systemd 验收覆盖的是导入请求。
- 撤销记录写入失败、恢复原配置本身失败两条路径没有单独的测试。
