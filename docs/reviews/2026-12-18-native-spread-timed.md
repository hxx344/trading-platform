# 原生跨所分时开仓与平仓审查记录

2026-12-18，R3，回退版本 `v0.307.2`。变更前的行为、影响面、失败路径、回退与文件清单见[原生跨所套利](../native-spread.md)。

## 范围和方式

- 首审固定 `7caa7acb..190eb8af`，由三个独立只读审查者分别核对分批调度和恢复、执行器和连接器、前端与契约。增量复核由新审查者限定在 `190eb8af..df7a5680` 和 `df7a5680..a0ae9577` 的改动函数、直接调用点与对应测试。
- 源码覆盖 `src/native-contracts.ts`、`src/native-spread/{rules,records,ladder,timed,order-policy,execution,executor-runtime}.ts`、`src/connector.ts`、`src/legs/executor.ts`、`src/live/{binance,bybit,gate,hyperliquid,okx,variational}.ts`、`src/vendor/variational-market.{mjs,d.mts}` 和 `web/src/{NativeSpreadPage.tsx,native-spread-form.ts,native-spread-requests.ts}`。
- 测试和文档包括 `test/{boundaries,native-spread,native-spread-timed,variational-send-fence,live-binance,live-bybit,live-gate,live-hyperliquid,live-okx}.test.ts`、`test/harness.ts`、`web/test/native-spread-{form,requests}.test.mjs`、`web/browser/native-spread-timed.test.mjs`、`docs/native-spread.md`、`LESSONS.md` 与本记录。发布另改 `package.json` 版本。
- 按 Codex Security 差异审查流程本地核查。用户通过预览确认授权方向、总量、上限、间隔和价差。浏览器输入、断连和交易所回报均须验证。落盘前核对账户绑定、合约身份、初始底仓与规则占用，受理批次和更新进度在同一写者事务中完成。重点检查提前发单、重复开平、回报误判及人工交接。插件预检能读取工作树和 HEAD，启动时却报告工作树不可解析，未生成插件报告。

## 首审发现和处理

1. **P0** 服务器向前校时会缩短最短间隔。批次结清后增加进程内单调时钟限制，重启按落盘时间恢复。模拟墙钟前移 17 秒而实际经过 5 秒，验证 15 秒间隔未到时不受理。
2. **P0** Hyperliquid 的拒绝与成交或挂单并存、合约不符、网关故障带拒单文本时，可能忽略实际成交。矛盾或不可识别的下单应答保留结果未知，按原号核查。
3. **P0** 其余五家价格拒单如果同时出现成交或订单身份矛盾，可能被视为安全续单。收紧明确拒单格式，分别覆盖成交字段、受理编号、错误客户编号和部分成功等异常。
4. **P1** 最后发送检查和 Var 询价断流时丢失失败原因。保留临发报价失效标志，只在确认未发时等待新报价。鉴权、持仓变化与已发结果未知不走此分支。
5. **P1** 恢复账本缺少已受理任务时，降级票据污染原方向。转人工前保存原号、清理在途引用，验证停止后仍保留分时平仓方向、数量与原因。
6. **P1** 已确认的自成交保护、风控等撤单曾混同 IOC 零成交。保留撤单分类并区分分时与原整轮策略。覆盖 `expired` 归一化、原号查询、普通 IOC 及含实际成交的路径。
7. **P2** 真实入口启动应答丢失缺少验收。浏览器模拟服务端入账后断线，先返回未知再核实受理，仅发送一次启动请求，核实之前禁止再次预览。

## 增量复核

第一轮复核确认时钟、临发守卫、恢复、非 IOC 撤单和断线查证已修复。拒单证据仍有一项 P0 未闭环。Hyperliquid 的外层回报和 HTTP 状态可能与内层结果冲突，Bybit 和 OKX 的元数据中可能出现嵌套订单，Gate 的鉴权错误会绕过冲突处理，Var 的响应状态码可能与 HTTP 状态不一致。`a0ae9577` 进一步限制回报结构并加入上述五所反例。定向检查 17 项通过，3 项 POSIX 权限测试留给 Ubuntu CI。

第二轮增量复核确认上述冲突均保留结果未知，不附带价格拒绝标记。Gate 鉴权失败仍停用该凭据。已知 P0、P1、P2 均已修复，无未解决的阻断问题。

## 验证与限制

- Windows 原生 `pnpm check`、`pnpm build:web` 通过。`node --test test/native-spread.test.ts test/native-spread-timed.test.ts` 119 项通过。修复前已通过的梯度、策略、资金费及表单用例按影响面复用。时钟、模块边界、Var 发送、Hyperliquid、四所增量分类测试通过。尾批测试注入与模拟时间一致的单调时钟后通过。
- `node scripts/test-native-rollback.ts` 的三组旧版矩阵通过。分时测试另核对旧版可读的暂停、在途停止和重新接管标志。回退前停止计划、核对两所委托及仓位、交接余量。无数据库结构迁移。
- `node --test web/browser/native-spread-timed.test.mjs` 替身浏览器验收通过，覆盖 1280 与 390 像素、预览、进度、断线查证和停止。复用未改变的网页构建。
- Windows 不提供 Linux 账户锁，OKX 进程锁用例本地失败，由主线 Ubuntu CI 核验。未使用 WSL，未实盘下单，未部署服务器。
