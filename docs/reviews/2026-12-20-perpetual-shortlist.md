# 合约价差采集与费后候选审查

2026-12-20，R2。功能及修复范围 `195b3b65..5e81a4e7`。回滚到已发布的 `v0.339.0`，无需调整配置或迁移缓存。

## 范围

- `src/vendor/perpetual-{market-metrics-service,funding-history-service,scanner-data-service}.mjs`、`perpetual-{funding-history,scanner-data}.ts`。核对批量指标的缓存唤醒、热缓存淘汰、历史共同截止和缺口识别。
- `web/src/monitor-perpetual/` 的 SSE 展示、筛选订阅、队列与排序、候选区和详情定位。沿用完整报价身份、现有筛选和深度校验，不改交易、鉴权、写入或网络预算。
- 对应模块文档、后台和页面定向测试及 `web/browser/monitor-loading.test.mjs`。

## 审查

作者自审后，独立只读审查者检查 `195b3b65..1ab884c3`，发现 1 项 P1、2 项 P2。修复提交 `eae3dc28`。

- P1。历史先发现同名合约重新上市时，下一批请求若挂起，旧的 24h 窗口可能继续参与筛选。现在换代和就绪数据失效时直接重建报告，普通增量独立计时。用 181 对组合复现换代及后续请求悬挂，分别断言旧窗口立即消失、已收到的新结果在 200 ms 内发布，结束后定时器清零。
- P2。多个订阅共享历史缓存时，一次读取失败可能波及其他候选，另一订阅成功又可能掩盖先前失败。按合约保留失败标记，并按组合显示。断言失败与正常合约并存、未互相覆盖、重读后恢复。
- P2。仅为排序请求数据时，到期下架且未登记的行仍计入待采集。登记和计数共用到期判定。断言历史和指定腿金额都跳过该行。

第二名独立审查者仅复核 `1ab884c3..eae3dc28` 和直接调用方，确认换代和下架计数已修复，没有 P0/P1。失败隔离还有两种 P2 边界，在 `5e81a4e7` 处理。

- 首次请求失败、报告为空时，仅在错误未指向具体合约时显示全局失败。有失败键时，新加入的未读组合仍显示采集中。
- 缓存已有 500 腿时，失败批次先移除再插入当前键，防止本次失败标志先被淘汰。发生淘汰时更新已有报告，移除被淘汰记录。验证 59,999 ms 时未重试、60,000 ms 时重试一次。

第三名独立审查者在 `eae3dc28..5e81a4e7` 内核对两项失败路径的断言及资金费、市场指标共享缓存调用方。两项 P2 均已修复，无新增 P0、P1 或 P2，复审通过。

## Windows 原生验证

功能基线通过 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 和 `git diff --check`。下列定向测试 219 项通过。浏览器 `node --test --test-name-pattern='合约' web/browser/monitor-loading.test.mjs` 8 项通过，检查 1280×800、390×844 无横向溢出和 CSP 报错，核对键盘展开、手动排序恢复、标记价、过期与历史缺口。浏览器检查之后仅调整队列对已就绪同伴腿时间戳的进度判定，补测无进展让位，移除本机截图开关。

```powershell
node --test --test-concurrency=3 test/monitor-perpetual.test.ts test/monitor-perpetual-metrics.test.ts test/monitor-perpetual-funding.test.ts test/perpetual/market-metrics.test.mjs test/perpetual/metrics-reader.test.mjs test/perpetual/funding-history.test.mjs test/perpetual/scanner-data.test.mjs test/web-css.test.ts web/test/perpetual/scanner-data-feed.test.mjs web/test/perpetual/scanner-filters.test.mjs web/test/perpetual/scanner-sort.test.mjs web/test/perpetual/opportunity.test.mjs web/test/perpetual/shortlist.test.mjs web/test/perpetual/polling.test.mjs web/test/perpetual/funding-history-feed.test.mjs web/test/perpetual/variational-funding.test.mjs
```

增量修复前，以下第一条命令的 4 项测试全部复现问题。修复后 4 项通过，第二条命令的 93 项通过。重新运行 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、上述浏览器命令 8 项和 `git diff --cached --check` 均通过。后端未再改动，复用基线结果。

```powershell
node --test --test-name-pattern='relisting discovered|ordinary additions|different subscriber|sort progress' web/test/perpetual/scanner-data-feed.test.mjs web/test/perpetual/funding-history-feed.test.mjs web/test/perpetual/shortlist.test.mjs
node --test web/test/perpetual/market-metrics-feed.test.mjs web/test/perpetual/funding-history-feed.test.mjs web/test/perpetual/scanner-data-feed.test.mjs web/test/perpetual/scanner-filters.test.mjs web/test/perpetual/scanner-sort.test.mjs web/test/perpetual/shortlist.test.mjs
```

末轮的第一条命令复现两项边界问题，修复后两项通过。第二条命令 31 项通过，第三条命令 3 项通过。重新运行 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 和 `git diff --cached --check` 均通过。其余场景复用上一轮结果。

```powershell
node --test --test-name-pattern='a cold history failure|a full cache retains' web/test/perpetual/funding-history-feed.test.mjs
node --test web/test/perpetual/market-metrics-feed.test.mjs web/test/perpetual/funding-history-feed.test.mjs web/test/perpetual/shortlist.test.mjs
node --test --test-name-pattern='合约价差按全量|合约排行和稳定度|合约同名重上' web/browser/monitor-loading.test.mjs
```

## 同输入回放

Chrome 依次加载各版 Vite 构建，旧版用 `195b3b65` 的同路径源文件构建。替身提供 166 个币种，其中 164 个各有 11 场所，另两个分别有 9 和 4 场所。开资金费页，按 ROC 降序，两腿 24h 成交额下限均为 1 USD，报价和模拟成交额有效。每次 scanner-data 应答固定等待 50 ms。从第一次请求到页面显示全部 18,124 个方向匹配为止，单次实测如下。

| 版本 | HTTP 请求 | 榜单首行可见 | 完成全量匹配 |
| --- | ---: | ---: | ---: |
| v0.339.0 | 303 | 307 ms | 20.151 s |
| `1ab884c3` | 34 | 148 ms | 2.496 s |
| `eae3dc28` | 34 | 341 ms | 2.702 s |
| `5e81a4e7` | 34 | 348 ms | 2.184 s |

全量匹配约快 7.5 至 9.2 倍。首行耗时有波动，未证实首行加速。

另用隔离时钟比较同规模队列，11 场所按币种枚举相异场所对，取前 9,062 对，双向共 18,124 个候选。时间只计算排队与每次 50 ms 的模拟请求，不计浏览器渲染。

| 场景 | v0.339.0 | 本次改动 |
| --- | ---: | ---: |
| 全部指标已就绪，覆盖同样的 1,815 个合约 | 15.15 s | 1.70 s |
| 各对首次登记 1 s 后才有历史，20 s 内完成 | 180 对 | 930 对 |
| 首币 55 对一直等待，其余历史可读，20 s 内完成 | 0 对 | 9,007 对 |
| 单独 31 对，前 30 对完全停滞，第 31 对可读，首个可用结果 | 1,201.8 s | 0.10 s |

前台连续帧合并窗口由 20 s 变成 200 ms，源广播和 HTTP 轮询不随之加速。回放只测已知输入，不能推算实盘倍数。未接真实交易所、账户或服务器。全市场首次回补仍受场所预算、并发、历史覆盖、网络及 180 对未决登记上限影响。Linux 全量测试由主线 CI 执行。
