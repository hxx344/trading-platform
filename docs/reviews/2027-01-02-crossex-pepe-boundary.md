# CrossEx PEPE 分段累计量恰好到毫秒末尾的复核

2027-01-02 · R3 · `81ba69d7..cc476938`。范围为 `src/crossex/pepe-review.ts` 的 `verifyProgress`、`test/crossex-generic-recovery-speed.test.ts` 和 [模块说明](../crossex.md#pepe-带仓停止的完整毫秒边界2027-01-02r3)。回滚按模块文档使用已核实正式版 `v0.438.1`，回退会恢复旧判定。须先停止写入、核清原单和在途，保留原账本。

## 复现与范围

在[上一轮](2027-01-02-crossex-pepe-progress.md)同一份六笔脱敏样例上，把第一毫秒四笔的 15 个非空子集和第二毫秒开始后的两个非终态累计量分别回放。16 个落在组内的进度通过，第一组全部四笔的 39,086 在六位截短时仍拒绝。它的原金额为 152.2752886，六位向下截短为 0.003895。现场旧诊断只有进度条数，不能据此断言现场中间量就是该值。

P1 `CX-PEPE-STOP-BOUNDARY` 的原因是已匹配整组的累计量在通用精度检查前就从待核集合删除，合法截短被视为直接矛盾。现在先核分段明示金额、附加精度，只有本单属于原有六位截短争议、累计量尚未到达终态且主均价单独不符时，才交给已有的整笔数量、余量金额和固定截短值核验。完整毫秒的整笔均需纳入，下一毫秒一笔也不能提前取用。未扩大自动核单、续批、提交交易或账户权限。已经确认的明确冲突不能被覆盖。

## 审查与验证

- 原生 Windows 回放先失败后修复。运行 `pnpm quality:plan --risk R3`、`pnpm check`、`git diff --cached --check`，并对 `test/crossex-generic-recovery-speed.test.ts` 与 `test/crossex-evidence-facts.test.ts` 执行 `CX-PEPE-` 定向集，19 项通过。包括 17 个中间量、跨组多段、第二轮反序、错额、向上舍入、附加均价矛盾、既有反证、无新增发单和撤单。扩展定向集和 Linux 固定候选需在发布前完成。
- 固定版本独立只读深审通过。复核了累计量集合、边界整组、剩余量为零、独立原金额、两轮实仓、任务版本与既有反证。上述 P1 闭环，无新增 P0、P1 或 P2。Codex Security 差异入口未识别本地工作树，按补丁风险规程对固定差异与直接调用方本地审查，未使用云端扫描。差异 SHA-256 为 `74836f163fef636d63ff69812b19a3ec7b2b36e80376e48dadef91208a421c1d`。
- 没有页面、依赖、配置或接口变更，复用上版 `pnpm build:web` 和 PEPE 桌面、手机双宽替身。上版主线首轮浏览器分片本地回环连接重置，受影响的 KORU 测试 Windows 原生重跑及主线自动复跑通过，已核实签名与附件。未运行真实服务、交易操作、SSH 或部署。

~~~quality
{"reviewed":"cc476938155a62a8cabf731a6bf6482405d127b4","findings":[{"id":"CX-PEPE-STOP-BOUNDARY","severity":"P1","cause":"group-end-discarded-before-truncation-check","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-STOP-BOUNDARY 六笔两毫秒的全部 17 个中间累计量按相同精度核验，拒绝错价、错额及额外约束冲突"}]}
~~~
