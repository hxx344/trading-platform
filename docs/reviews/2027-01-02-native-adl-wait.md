# 原生跨所配对 ADL 待核仓提示审查（2027-01-02）

本批为 R3，功能差异 `c6b24e2b..9f075305`。涉及持仓快照、ADL 守护的只读说明、配对表标签、样式和替身测试。行为与回退见[模块说明](../native-spread.md#adl-待核仓原因2027-01-02r3)，已核实回滚版本 [v0.438.3](https://github.com/hxx344/trading-platform/releases/tag/v0.438.3) 的正式版和签名附件。

## 范围与审查

- 后端核对 [ADL 守护](../../src/native-spread/adl-guard.ts) 的巡检短路条件、快照有效性、基线建立与清除、同一合约的多腿、账户绑定、成交回写、在途任务与合约锁。未决事件优先，监控与加仓仍需通过原条件。只读说明使用固定文案和交易所名称，未拼接原始错误、账户键或订单号。
- 前端核对 [配对表](../../web/src/native-spread/NativeSpreadPage.tsx) 和[持仓时效](../../web/src/native-spread/native-spread-form.ts)。页面数据失效时说明当前无法核仓的原因，旧接口给出未取得核仓结果的提示。仅待核状态可展开提示，无新请求或写入。
- 由作者自审，另在隔离作者上下文的两个只读会话分别审查后端和页面。合并两路相同根因后有下列两项 P1，未发现 P0 或 P2。

## 修复与复核

| 问题 | 触发及处理 | 失败场景回归 |
| --- | --- | --- |
| P1 ADL-WAIT-ACK | 人工确认后复用持仓快照，旧提示误称事件尚未核清。现在只依据实时未决列表显示处理中，上轮巡检的任务或锁提示标出时间语境。 | [同一快照从未决到确认，再重新巡检](../../test/native-adl-recovery.test.ts#L485)、[锁释放与快照替换](../../test/native-adl-recovery.test.ts#L503) |
| P1 ADL-WAIT-OWNER | 账户换绑到新仓后，旧基线的成交或仓量可能先于归属核对显示。解释旧仓前先比较双腿账户、模式与凭据版本。 | [只减成交等回写前后的换绑](../../test/native-adl-recovery.test.ts#L467) |

增量 `9f075305..18605f45`。新增或加严的三条断言先在修复前失败，修复后通过。独立增量复核通过，两项 P1 已闭环，未发现新增 P0、P1 或 P2。

## 验收

- Windows 原生运行 `pnpm check`、`pnpm quality:test --risk R3`、`pnpm build:web` 和 `git diff --check` 通过。增量修改后再跑 `pnpm check` 及原生 ADL 恢复、单腿、跨所测试共 173 例，全部通过。前端及其接口未变，复用首轮构建与浏览器验证。定向集含 [ADL 核仓与原单恢复](../../test/native-adl-recovery.test.ts)、[单腿结清](../../test/native-single.test.ts)、[配对加仓](../../test/native-spread.test.ts) 和[前端状态](../../web/test/native-spread-form.test.mjs)。
- Chrome + Playwright 运行 `node --test --test-timeout=90000 web/browser/native-spread-timed.test.mjs`，14 例通过。1280×800 悬停、移开、聚焦和 Esc，390×844 模拟触屏点按，核对提示位置、数据过期、未决优先、恢复监控、无横向溢出、CSP 或交易写入。
- Linux 全量、安装和巡检由候选 CI 验收，正式版另由主线 CI 与签名工作流验收。未连接实盘，未运行 WSL，未部署服务器。

~~~quality
{
  "reviewed": "18605f454a1690e640dc3ea33969b4b0954672fa",
  "findings": [
    {
      "id": "ADL-WAIT-ACK",
      "severity": "P1",
      "cause": "cached-adl-incident-after-ack",
      "file": "test/native-adl-recovery.test.ts",
      "title": "ADL 人工确认后复用同一快照不再提示事件未核清，重新巡检才恢复监控"
    },
    {
      "id": "ADL-WAIT-OWNER",
      "severity": "P1",
      "cause": "adl-diagnostic-before-account-match",
      "file": "test/native-adl-recovery.test.ts",
      "title": "ADL 原账户只减成交等回写时换绑，不向新账户提示旧成交或旧仓量"
    }
  ]
}
~~~
