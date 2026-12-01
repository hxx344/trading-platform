import type { RecordingView } from '../../../src/varlighter/views.ts';
import { Badge } from './parts.tsx';
import { binanceRecordingConnection, recordingReportFresh, recordingStatus } from './varlighter-form.ts';
import { formatDbBytes } from './varlighter-lead-form.ts';

const counts = new Intl.NumberFormat('zh-CN');
const clock = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const count = (value: number | undefined) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? counts.format(value) : '—';
const time = (value: number | null | undefined) => typeof value === 'number' && Number.isFinite(new Date(value).getTime()) ? clock.format(value) : '—';

/** 复用总览快照，分别按工作线程维护与参考腿报告自己的时刻判断时效。 */
export function RecordingPanel({ record, now, fresh }: { record?: RecordingView; now: number; fresh: boolean }) {
  const status = record && recordingStatus(record, fresh, now);
  const policy = record?.policy, storage = record?.storage, ref = record?.binance;
  const connection = binanceRecordingConnection(ref, fresh, now, policy?.maintenanceMs);
  const currentStorage = fresh && storage && !storage.error && recordingReportFresh(storage.checkedAt, now, policy?.maintenanceMs);
  const currentRef = fresh && recordingReportFresh(ref?.reportedAt, now, policy?.maintenanceMs);
  return <section className="panel vl-record" aria-label="逐笔录制">
    <header className="panel-heading">
      <h2>逐笔录制 {status ? <Badge tone={status.tone}>{status.text}</Badge> : null}</h2>
      <span className="muted">{fresh ? '状态时间' : '上次快照'} {time(now)}</span>
    </header>
    {!record ? <p className="vl-note">服务未提供逐笔录制状态。</p> : <>
      <div className="vl-record-line"><strong>配对双腿与信号</strong><span>DEX 服务本次启动以来 · 跟踪 {count(record.legs)} 条腿</span></div>
      {record.error ? <p className="vl-note err" role="status">{fresh ? '录制错误' : '上次录制错误'}：{record.error}</p> : null}
      <dl className="vl-acc-facts vl-record-facts">
        <div><dt>积压（含在途未确认）</dt><dd>{count(record.pending)} 条</dd></div>
        <div><dt>累计丢弃（逐笔与信号）</dt><dd>{count(record.dropped)} 条</dd></div>
        <div><dt>已确认逐笔</dt><dd>{count(record.written)} 行</dd></div>
        <div><dt>已确认信号</dt><dd>{count(record.signals)} 条</dd></div>
        <div><dt>最近成功写入（主循环采样时刻）</dt><dd>{record.lastWriteAt === null ? '本次尚无写入' : time(record.lastWriteAt)}</dd></div>
      </dl>
      <div className="vl-record-line">
        <strong>共享录制库</strong>
        {storage === undefined ? <span>上次批次回报在用 <b>{formatDbBytes(record.bytes, 'iec')}</b>，维护时刻未上报{record.full === true ? '，当时已停写' : ''}。</span>
          : storage?.checkedAt == null ? <span>尚无本次工作线程的成功维护读数。</span>
            : <><span>在用 <b>{formatDbBytes(storage.bytes, 'iec')}</b> · 磁盘可用 {storage.freeBytes == null ? '未测得' : formatDbBytes(storage.freeBytes, 'iec')}</span>
              <span>成功维护 {time(storage.checkedAt)} · {currentStorage ? '' : '上次判定'}{storage.full === true ? '存储保护停写' : storage.full === false ? '允许写入' : '保护状态未上报'}</span></>}
        {policy ? <span>保留 {count(policy.retentionDays)} 天。库在用超过 {formatDbBytes(policy.maxBytes, 'iec')} 或磁盘可用低于 {formatDbBytes(policy.minFreeBytes, 'iec')} 时停写。</span> : <span>服务未提供保留期与保护阈值。</span>}
      </div>
      {storage?.error ? <p className="vl-note err" role="status">上次存储维护错误：{storage.error}</p> : null}
      <div className="vl-record-line">
        <strong>Binance 参考腿</strong><Badge tone={connection.tone}>{connection.text}</Badge>
        {ref ? <><span>本次工作线程启动以来 · 已确认逐笔 {count(ref.written)} 行 · 丢弃 {count(ref.dropped)} 行</span>
          <span>已核价 {count(ref.matched)} / {count(ref.pairs)} 对 · {count(ref.symbols)} 个合约</span>
          <span>参考腿报告 {time(ref.reportedAt)} · 最近一档 {ref.lastTickAt === null ? '尚无' : time(ref.lastTickAt)}</span></> : null}
      </div>
      {ref?.error ? <p className="vl-note err" role="status">{currentRef ? 'Binance 参考腿错误' : '上次 Binance 参考腿错误'}：{ref.error}</p> : null}
    </>}
  </section>;
}
