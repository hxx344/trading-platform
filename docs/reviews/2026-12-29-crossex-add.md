# CrossEx 已有配对加仓

2026-12-29，R3。对应[已有配对加仓与参数回填](../crossex.md#已有配对加仓与参数回填2026-12-29r3)。普通开仓只提交本次增量，原有归属、进度、额度、UID 写锁与未决恢复沿用现有执行流程。

## 范围与方法

- 只读规划后先写行为和回滚范围。首审 `7bd89140..ef4d5eff`，两名隔离作者上下文的审查者分别核查页面和执行路径。资金与权限按 Codex Security 固定差异评估，检查同账户分仓、凭据轮换、确认时效、授权与原号重放。
- 对齐主线的配对杠杆和资金费改动后，复用主线的 `pairKey` 导入，保留 `pairLeverageDraft`，其余增删行与首审一致。增量复审 `5171c568..7692631a` 限本轮修复、直接调用方与对应测试。同步至 `0cef987b` 后，实际功能基线为 `0ac32c67`，增量修复为 `b893f073`。
- 服务涉及 `src/crossex/{types,portfolio-risk,service}.ts`。页面涉及 `web/src/crossex/` 下的组合工作台、委托、持仓、任务、区域定位、表单和读写逻辑。同步模块说明、索引、组合服务测试、表单单测和浏览器验收。

## 首审问题与修复

| 级别 | 问题 | 修复与验证 |
| --- | --- | --- |
| P1 | 同量换仓仍可沿用旧确认 | 在目标组账户快照上绑定持仓标识。已观察到的标识变化或丢失会使原草稿失效。带标识的普通加仓在受理时重读账户、重验预览与归属。换仓、丢失标识、读失败、过期均拒绝，原任务与订单数不变。 |
| P2 | 同 UID 更换凭据后参数与授权的范围不清 | 模块说明明确沿用本组开仓参数须重新填入及确认。共享腿两组换绑后旧预览均拒绝。 |
| P2 | 原金额折算的长数量无法回填 | 加仓数量与每批上限按服务端格式校验。测试覆盖万亿数量、24 位小数及越界拒绝。 |
| P2 | 切换配对时定位到尚未就绪的委托区 | 目标组切换结束后定位一次，桌面和手机均断言数量输入框位于视口内。 |

新审查者独立深审增量，确认上述四项闭环，无遗留 P0、P1、P2。核对了提交前急停、暂停代次、预览归属、实时杠杆及原号回执重放。新增四种失败情形的第二次确认使用同一预览和新请求号，验证失败后预览已失效。未在新增读回期间单独注入急停或同号重放。若交易所首次读数及预览均没有持仓标识，沿用原有数量与账本核验，无法单凭数量判断同量换仓。

## 验证记录

- Windows 原生执行 `pnpm check`、`pnpm build:web`、`git diff --check` 通过。原首审基线的定向测试 361 项、浏览器 23 项通过。集成最新委托区和修复后重新执行以下验证。
- `node --test --test-concurrency=3 test/crossex-portfolio.test.ts test/crossex-execution.test.ts test/crossex-rpi.test.ts web/test/crossex-form.test.mjs web/test/crossex-portfolio.test.mjs` 共 375 项，374 项首次通过。原始列表认单场景首次在 `crossex-execution.test.ts:2028` 返回账户现场过期，独立临时目录串行执行 `node --test --test-concurrency=1 --test-name-pattern="已采集原始列表不再用缺失身份" test/crossex-execution.test.ts` 通过，保留原时效和断言。
- `node --test --test-concurrency=2 web/browser/crossex-portfolio.test.mjs web/browser/crossex-balance.test.mjs web/browser/crossex-sizing.test.mjs web/browser/crossex-orders.test.mjs web/browser/crossex-maker.test.mjs` 24 项通过。查看 1280 和 390 宽度替身截图。桌面从 20 股试加 5 股并取消，手机在部分平仓后从 17 股加 4 股，核对两腿仅各新增 4 股。错误预览、同量换仓、原任务变化均未发送启动请求。
- 从 `b1b556f9` 同步至 `8e16662a` 和 `0cef987b` 时，上游只补充了定价、WebSocket 和自动恢复替身、审查文档及版本，未改运行源码，以上测试未引用变更的替身。`git range-diff` 核对两笔补丁相同，重跑 `pnpm check` 通过，复用构建和定向回归。未使用 WSL，Linux 全量由正式发布提交的主线 CI 验证。未连接实盘或部署服务器。

## 发布检查与浏览器清理

- 保留 `d97ac793` 的 [v0.413.0 主线 CI](https://github.com/hxx344/trading-platform/actions/runs/52509993752) 和标签。首轮失败涉及 DEX 返佣缓存与多腿费率求解耗时，自动重跑后是求解器的 ETH 锚定组合断言。三项在 Windows 原生串行复跑通过，未改相关模块或阈值。
- 在同一提交的[完整补验](https://github.com/hxx344/trading-platform/actions/runs/52510706635)中，交易断言完成后两个组合页面的轮询回调仍在读取响应。浏览器关闭与响应解析重叠，导致用例退出失败。按 R1 自审修复 `web/browser/crossex-portfolio.test.mjs` 的共用清理顺序，先等待路由回调结束再关闭页面。保留异常与交易断言，生产代码不变。

- 修复后 `pnpm check` 通过。`node --test --test-concurrency=1 web/browser/crossex-portfolio.test.mjs` 9 项通过。另在隔离替身中将状态响应延迟至清理开始，断言解析完成后才关闭页面。复用相同生产代码的构建和其他回归结果，重新发布的提交由主线 CI 验证。

## 回滚

停发新计划，核清在途、残腿与未决后保留配置和原账本。可回退到已核实 9 项锁定附件的 [v0.412.2](https://github.com/hxx344/trading-platform/releases/tag/v0.412.2)。旧版忽略额外的回填参数。回滚不能撤销已成交委托。
