# B2 Var 公共行情解析审查

2026-12-03，R2。范围为 `v0.158.2` 到本批重构提交，涵盖公开统计解析、三个消费入口、筛选模型的兼容导出、行情测试、架构守卫及对应文档。回滚版本为 B1 正式版 `v0.158.2`，沿用现有配置和数据目录。

## 独立审查

首轮由独立只读审查者对照固定差异与重构前源码。连接器和原生价差详情只更换 REST 解析器的导入，筛选器继续负责 WebSocket 状态、关注名单与排序。标的可交易性、认证询价和账户绑定沿用各自的业务入口。[公共解析](../../src/vendor/variational-stats.ts) · [筛选器](../../src/var-screener/feed.ts) · [连接器](../../src/live/variational.ts) · [价差详情](../../src/native-spread/details.ts)

审查者逐项比对 20 个旧运行时导出名称、215 组 REST 输入和 418 个 WebSocket 帧，解析结果一致。P0、P1、P2、P3 均为 0。

对齐 B1 后，另一名审查者复核了守卫和架构表的增量。守卫移除了已消失的 `live/variational → var-screener/model` 例外，新增解析器无反向导入。五项守卫全部通过，B1 及其他批次记录完整。增量复核 P0–P3 均为 0。

## 验证

- Windows 原生运行 `pnpm check`、`pnpm build:web` 通过。筛选器、页面模型和原生价差详情 23 项测试，以及原生连接器中匹配 `Variational` 的 4 项测试通过。
- 同一份 REST 响应经筛选器采集、详情的公开回退和连接器读取。用例核对来源与接收时刻、OI 两侧及合计的舍入、年化小数与周期秒、缺失值、同名永续的报价优先级及三档买卖价。另取 Git 基线 `7e639ce` 的解析器，以 13 批输入比对两个新旧入口，快照、报价表及错误一致。[固定响应](../../test/fixtures/variational-stats.ts) · [筛选测试](../../test/var-screener.test.ts) · [详情测试](../../test/native-spread-details.test.ts)
- 对齐 B1 后确认以上解析与调用文件内容相同，重跑类型检查、同一批响应的两项集成测试及 A 批五项守卫，全部通过。对 `v0.158.2` 和 B2 的独立 Git 归档运行 `deploy/component-digests.mjs`，只有 `executor` 源码指纹变化。[架构守卫](../../test/architecture.test.ts) · [组件指纹](../../deploy/component-digests.mjs)

本地使用离线行情与账户替身。真实交易所接口、真实订单及服务器部署未运行。Linux 全量分片和安装验收由发布流程的 Ubuntu CI 执行。
