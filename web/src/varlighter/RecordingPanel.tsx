import { LoaderCircle } from 'lucide-react';
import type { RecordingView } from '../../../src/varlighter/views.ts';
import { api } from '../api.ts';
import { Callout } from '../StateViews.tsx';
import { Badge, useWrite } from './parts.tsx';
import { RECORD_VENUE_OPTIONS, refRecordingConnection, recordingReportFresh, recordingStatus, recordingToggleBody, type RecordVenue, VARLIGHTER_BASE } from './varlighter-form.ts';
import { formatDbBytes } from './varlighter-lead-form.ts';

const counts = new Intl.NumberFormat('zh-CN');
const clock = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const count = (value: number | undefined) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? counts.format(value) : '—';
const time = (value: number | null | undefined) => typeof value === 'number' && Number.isFinite(new Date(value).getTime()) ? clock.format(value) : '—';

/** 复用总览快照，分别按工作线程维护与参考腿报告自己的时刻判断时效。 */
export function RecordingPanel({ record, now, fresh, onChanged }: { record?: RecordingView; now: number; fresh: boolean; onChanged?: () => Promise<void> }) {
  const write = useWrite();
  const status = record && recordingStatus(record, fresh, now);
  const policy = record?.policy, storage = record?.storage;
  const settings = record?.settings;
  const unavailable = record?.available === false;
  const canToggle = Boolean(settings) && !unavailable && fresh && write.busy === null;
  const binanceEnabled = settings ? settings.enabled && settings.venues.binance : true;
  const arcusEnabled = settings ? settings.enabled && Boolean(settings.venues.arcus) : true;
  const currentStorage = fresh && storage && !storage.error && recordingReportFresh(storage.checkedAt, now, policy?.maintenanceMs);
  const refs = [
    { key: 'binance', label: 'Binance 参考腿', ref: record?.binance, enabled: binanceEnabled },
    { key: 'arcus', label: 'Arcus 参考腿', ref: record?.arcus, enabled: arcusEnabled },
  ] as const;

  const toggleMaster = (next: boolean) => {
    if (!canToggle) return;
    void write.run(
      'master',
      async () => {
        const updated = await api<RecordingView>(`${VARLIGHTER_BASE}/recording`, { body: recordingToggleBody({ enabled: next }) });
        await onChanged?.().catch(() => {});
        return updated;
      },
      updated => {
        if (next && (updated.error || updated.on === false)) {
          return { tone: 'error', text: `逐笔录制总开关已保存，但写入端未能启动${updated.error ? `：${updated.error}` : ''}` };
        }
        return next ? '逐笔录制总开关已打开，按已选场所恢复写入' : '逐笔录制总开关已关闭，已停写所有逐笔、信号与参考腿';
      },
    );
  };
  const toggleVenue = (id: RecordVenue, label: string, next: boolean) => {
    if (!canToggle) return;
    void write.run(
      `venue:${id}`,
      async () => {
        const updated = await api<RecordingView>(`${VARLIGHTER_BASE}/recording`, { body: recordingToggleBody({ venue: { id, on: next } }) });
        await onChanged?.().catch(() => {});
        return updated;
      },
      updated => {
        const base = `${label}录制已${next ? '打开' : '关闭'}`;
        if (updated.settings && !updated.settings.enabled) return `${base}（总开关仍关闭，打开总开关后生效）`;
        if (updated.error || updated.on === false) return { tone: 'warning', text: `${base}，但写入端当前未运行${updated.error ? `：${updated.error}` : ''}` };
        return base;
      },
    );
  };

  return <section className="panel vl-record" aria-label="逐笔录制">
    <header className="panel-heading">
      <h2>逐笔录制 {status ? <Badge tone={status.tone}>{status.text}</Badge> : null}</h2>
      <span className="muted">{fresh ? '状态时间' : '上次快照'} {time(now)}</span>
    </header>
    {!record ? <p className="vl-note">服务未提供逐笔录制状态。</p> : <>
      {settings ? <div className="vl-record-controls">
        <div className="vl-record-master-row">
          <label className={settings.enabled ? 'vl-check on vl-record-master' : 'vl-check vl-record-master'}>
            <input type="checkbox" checked={settings.enabled} disabled={!canToggle} onChange={event => toggleMaster(event.target.checked)} />
            <span>逐笔录制总开关</span>
            {write.busy === 'master' ? <LoaderCircle className="spin" size={14} aria-hidden="true" /> : null}
          </label>
          <span className="muted">{unavailable ? '当前实例未开启录制库' : settings.enabled ? '按下列分场所勾选录库；含已开启且规格一致的配对' : '已停写所有逐笔、信号与参考腿，历史库保留'}</span>
        </div>
        <div className={settings.enabled ? 'vl-record-venues' : 'vl-record-venues off'} role="group" aria-label="分场所录制开关">
          {RECORD_VENUE_OPTIONS.map(item => {
            const on = Boolean(settings.venues[item.id]);
            const legs = item.id === 'binance' || item.id === 'arcus' ? undefined : record.venueLegs?.[item.id];
            const showLegs = legs !== undefined && (legs > 0 || (settings.enabled && on));
            return <label key={item.id} className={on ? 'vl-check on' : 'vl-check'}>
              <input type="checkbox" checked={on} disabled={!canToggle} onChange={event => toggleVenue(item.id, item.label, event.target.checked)} />
              <span>{item.label}{showLegs ? ` (${count(legs)} 腿)` : ''}</span>
              {write.busy === `venue:${item.id}` ? <LoaderCircle className="spin" size={14} aria-hidden="true" /> : null}
            </label>;
          })}
        </div>
        {settings.enabled && settings.venues.var ? <p className="vl-note">Var 腿按 60 秒轮询时间戳写入（优先按量询价，无有效询价时回退公开一档），包含已开启「仅采集」且规格一致的含 Var 配对。</p> : null}
        {write.message ? <div className="vl-record-feedback"><Callout tone={write.message.tone}>{write.message.text}</Callout></div> : null}
      </div> : null}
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
      {refs.map(item => {
        const conn = refRecordingConnection(item.ref, fresh, now, policy?.maintenanceMs, item.enabled);
        const currentRef = fresh && recordingReportFresh(item.ref?.reportedAt, now, policy?.maintenanceMs);
        return <div key={item.key}>
          <div className="vl-record-line">
            <strong>{item.label}</strong><Badge tone={conn.tone}>{conn.text}</Badge>
            {item.ref ? <><span>本次工作线程启动以来 · 已确认逐笔 {count(item.ref.written)} 行 · 丢弃 {count(item.ref.dropped)} 行</span>
              <span>已核价 {count(item.ref.matched)} / {count(item.ref.pairs)} 对 · {count(item.ref.symbols)} 个合约</span>
              <span>参考腿报告 {time(item.ref.reportedAt)} · 最近一档 {item.ref.lastTickAt === null ? '尚无' : time(item.ref.lastTickAt)}</span></> : null}
          </div>
          {item.enabled && item.ref?.error ? <p className="vl-note err" role="status">{currentRef ? `${item.label}错误` : `上次${item.label}错误`}：{item.ref.error}</p> : null}
        </div>;
      })}
    </>}
  </section>;
}
