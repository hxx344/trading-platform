import type { RecordingView } from '../../../src/varlighter/views.ts';
import { Badge } from './parts.tsx';
import { binanceRecordingConnection, recordingStatus } from './varlighter-form.ts';
import { formatDbBytes } from './varlighter-lead-form.ts';

const counts = new Intl.NumberFormat('zh-CN');
const clock = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const count = (value: number | undefined) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? counts.format(value) : '—';
const time = (value: number | undefined) => typeof value === 'number' && Number.isFinite(new Date(value).getTime()) ? clock.format(value) : '—';

/** 状态与快照时间都来自总览的同一次读取。bytes/full 是双腿批次带回的共享库维护结果。 */
export function RecordingPanel({ record, now, fresh }: { record?: RecordingView; now: number; fresh: boolean }) {
  const status = record && recordingStatus(record, fresh);
  const ref = record?.binance, connection = binanceRecordingConnection(ref, fresh);
  const policy = record?.policy;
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
        <div><dt>最近成功写入</dt><dd>{record.lastWriteAt === null ? '本次尚无写入' : time(record.lastWriteAt)}</dd></div>
      </dl>
      <div className="vl-record-line">
        <strong>共享录制库</strong><span>最近维护时在用 <b>{formatDbBytes(record.bytes, 'iec')}</b></span>
        {policy ? <span>保留 {count(policy.retentionDays)} 天。库在用超过 {formatDbBytes(policy.maxBytes, 'iec')} 或磁盘可用低于 {formatDbBytes(policy.minFreeBytes, 'iec')} 时停写。</span> : <span>服务未提供保留期与保护阈值。</span>}
        {!fresh && record.full ? <span>上次上报已触发存储保护</span> : null}
      </div>
      <div className="vl-record-line">
        <strong>Binance 参考腿</strong><Badge tone={connection.tone}>{connection.text}</Badge>
        {ref ? <><span>本次工作线程启动以来 · 已确认逐笔 {count(ref.written)} 行 · 丢弃 {count(ref.dropped)} 行</span>
          <span>已核价 {count(ref.matched)} / {count(ref.pairs)} 对 · {count(ref.symbols)} 个合约</span></> : null}
      </div>
      {ref?.error ? <p className="vl-note err" role="status">{fresh ? 'Binance 参考腿错误' : '上次 Binance 参考腿错误'}：{ref.error}</p> : null}
    </>}
  </section>;
}
