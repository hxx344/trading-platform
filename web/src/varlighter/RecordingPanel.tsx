import { useState, type FormEvent } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { RecordRetentionPreview, RecordingView } from '../../../src/varlighter/views.ts';
import { api } from '../api.ts';
import { Callout } from '../StateViews.tsx';
import { Badge, useWrite } from './parts.tsx';
import { RECORD_RETENTION_MAX_DAYS, RECORD_RETENTION_MIN_DAYS, RECORD_SYMBOLS_MAX, RECORD_VENUE_OPTIONS, formatDbBytes, recordCandidates, recordRetentionInput, recordSymbolInput, recordSymbolLegs, recordingRetentionBody,
  refRecordingConnection, recordingReportFresh, recordingStatus, recordingToggleBody, retentionApplied, retentionPreviewLines, type RecordVenue, VARLIGHTER_BASE } from './varlighter-form.ts';

const counts = new Intl.NumberFormat('zh-CN');
const clock = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const count = (value: number | undefined) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? counts.format(value) : '—';
const time = (value: number | null | undefined) => typeof value === 'number' && Number.isFinite(new Date(value).getTime()) ? clock.format(value) : '—';

/** 复用总览快照，分别按工作线程维护与参考腿报告自己的时刻判断时效。rows 是配对表，只用来列出可勾选加入名单的币种。 */
export function RecordingPanel({ record, now, fresh, rows = [], onChanged }: { record?: RecordingView; now: number; fresh: boolean; rows?: readonly { a: { symbol: string }; b: { symbol: string } }[]; onChanged?: () => Promise<void> }) {
  const write = useWrite();
  const [draft, setDraft] = useState('');
  const [draftError, setDraftError] = useState<string | null>(null);
  const [retentionDraft, setRetentionDraft] = useState('');
  const [retentionError, setRetentionError] = useState<string | null>(null);
  const [preview, setPreview] = useState<RecordRetentionPreview | null>(null);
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
  const listed = settings?.symbols, symbolRows = record?.symbols ?? [];
  const candidates = listed ? recordCandidates(rows, listed) : [];
  const listFull = (listed?.length ?? 0) >= RECORD_SYMBOLS_MAX;
  /** 成功返回 true。名单里的币种在上架它的场所各录一条腿，与配对是否启用无关。 */
  const toggleSymbol = async (id: string, next: boolean): Promise<boolean> => {
    if (!canToggle) return false;
    const done = await write.run(
      `symbol:${id}`,
      async () => {
        const updated = await api<RecordingView>(`${VARLIGHTER_BASE}/recording`, { body: recordingToggleBody({ symbol: { id, on: next } }) });
        await onChanged?.().catch(() => {});
        return updated;
      },
      updated => {
        if (!next) return `${id} 已移出录制名单，历史数据保留`;
        const row = updated.symbols?.find(item => item.symbol === id);
        const base = `${id} 已加入录制名单`;
        if (updated.settings && !updated.settings.enabled) return `${base}（总开关仍关闭，打开总开关后生效）`;
        if (updated.error || updated.on === false) return { tone: 'warning', text: `${base}，但写入端当前未运行${updated.error ? `：${updated.error}` : ''}` };
        if (row && !row.legs.length) return { tone: 'warning', text: `${base}，但目前没有场所上架这个代码（或目录还没取到），上架后自动开始录` };
        if (row?.legs.some(leg => leg.mode === 'stats')) return { tone: 'warning', text: `${base}。Lighter 盘口名额已被实盘和名单靠前的币种占满，这个币种在部分场所改用全市场行情录：约每秒一批，买卖价比盘口滞后数秒，不适合与逐笔腿直接比价差` };
        return base;
      },
    );
    return done !== null;
  };
  const addSymbol = (event: FormEvent) => {
    event.preventDefault();
    if (!canToggle || !listed) return;
    const read = recordSymbolInput(draft, listed);
    if (!read.ok) { setDraftError(read.error); return; }
    setDraftError(null);
    void toggleSymbol(read.symbol, true).then(ok => { if (ok) setDraft(''); });
  };
  const savedDays = policy?.retentionDays;
  const minDays = policy?.minRetentionDays ?? RECORD_RETENTION_MIN_DAYS, maxDays = policy?.maxRetentionDays ?? RECORD_RETENTION_MAX_DAYS;
  // 旧服务的 policy 没有上下界，也不认 retentionDays，不显示设置入口。
  const retentionSettable = policy?.minRetentionDays !== undefined && typeof savedDays === 'number';
  const appliedMs = storage?.retentionMs;
  const saveRetention = async (days: number, confirm: RecordRetentionPreview['confirm']): Promise<boolean> => {
    const done = await write.run(
      'retention',
      async () => {
        const updated = await api<RecordingView>(`${VARLIGHTER_BASE}/recording`, { body: recordingRetentionBody(days, confirm) });
        await onChanged?.().catch(() => {});
        return updated;
      },
      updated => {
        if (updated.policy?.retentionDays !== days) return { tone: 'error', text: `服务没有采用 ${days} 天，当前保留期仍是 ${updated.policy?.retentionDays ?? '未知'} 天` };
        const state = retentionApplied(updated, days), base = `保留期已保存为 ${days} 天`;
        if (state === 'applied') return `${base}，写入端已按新值清理`;
        if (state === 'stopped') return { tone: 'warning', text: `${base}。录制总开关关着，写入端不运行、不清理，重新打开后按 ${days} 天清理` };
        if (state === 'down') return { tone: 'warning', text: `${base}。总开关开着但写入端没在运行，暂时不清理，恢复运行后按 ${days} 天清理；原因见下方录制状态` };
        if (state === 'unknown') return { tone: 'warning', text: `${base}，写入端没有回报实际采用的保留期` };
        return { tone: 'warning', text: `${base}，写入端还没按新值维护（约 1 分钟内），以下方「共享录制库」一行为准` };
      },
    );
    return done !== null;
  };
  const submitRetention = (event: FormEvent) => {
    event.preventDefault();
    if (!canToggle || !retentionSettable || typeof savedDays !== 'number' || preview) return;
    const read = recordRetentionInput(retentionDraft, savedDays, minDays, maxDays);
    if (!read.ok) { setRetentionError(read.error); return; }
    setRetentionError(null);
    if (!read.shortens) { void saveRetention(read.days, null).then(ok => { if (ok) setRetentionDraft(''); }); return; }
    void write.run(
      'retention',
      () => api<RecordRetentionPreview>(`${VARLIGHTER_BASE}/recording/retention-preview`, { body: { retentionDays: read.days } }),
      result => { setPreview(result); return { tone: 'warning', text: '还没有保存：请核对上方的删除范围，确认后才会保存' }; },
    );
  };
  const confirmRetention = () => {
    if (!preview?.confirm || !canToggle) return;
    const target = preview;
    void saveRetention(target.toDays, target.confirm).then(ok => {
      // 失败（含服务端发现保留期已变）时也撤掉旧预览：它给出的删除范围已不可信，须重新预览。
      setPreview(null);
      if (ok) setRetentionDraft('');
    });
  };
  const cancelRetention = () => { setPreview(null); write.clear(); };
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
          <span className="muted">{unavailable ? '当前实例未开启录制库' : settings.enabled ? '录哪些币种由下方名单决定，与配对是否启用、有没有持仓无关；分场所开关决定录哪些场所' : '已停写所有逐笔、信号与参考腿，历史库保留'}</span>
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
        {settings.enabled && settings.venues.var ? <p className="vl-note">Var 腿按 60 秒轮询时间戳写入：已启用配对的币种优先用按量询价，其余用公开一档。</p> : null}
        {listed ? <details className="vl-help">
          <summary>
            录制币种白名单明细（{count(listed.length)} / {RECORD_SYMBOLS_MAX} 个）
            <span className="muted"> · 展开查看或增删录制币种</span>
          </summary>
          <div className={settings.enabled ? 'vl-record-symbols' : 'vl-record-symbols off'} role="group" aria-label="按币种录制开关">
            <div className="vl-record-symbols-head">
              <strong>录制币种</strong>
              <span className="muted">{count(listed.length)} / {RECORD_SYMBOLS_MAX} 个 · 取消勾选即停录这个币种 · Lighter 两个场所各最多 10 个盘口名额，实盘优先，其余按名单先后；排不上的用全市场行情（滞后数秒）</span>
            </div>
            {symbolRows.length ? <ul className="vl-record-symbol-list">
              {symbolRows.map(row => <li key={row.symbol}>
                <label className="vl-check on">
                  <input type="checkbox" checked disabled={!canToggle} onChange={() => { void toggleSymbol(row.symbol, false); }} />
                  <span>{row.symbol}</span>
                  {write.busy === `symbol:${row.symbol}` ? <LoaderCircle className="spin" size={14} aria-hidden="true" /> : null}
                </label>
                <span className="vl-record-modes">{recordSymbolLegs(row).map(leg => <Badge key={leg.text} tone={leg.tone}>{leg.text}</Badge>)}</span>
              </li>)}
            </ul> : <p className="vl-note">名单是空的，当前不录任何币种的逐笔。在下面勾选或填写代码加入。</p>}
            <form className="vl-record-add" onSubmit={addSymbol}>
              <input type="text" value={draft} maxLength={24} placeholder="币种代码，如 BTC" aria-label="加入录制的币种代码" autoComplete="off" spellCheck={false}
                disabled={!canToggle || listFull} onChange={event => { setDraft(event.target.value); setDraftError(null); }} />
              <button
                type="submit"
                className="button secondary"
                disabled={!canToggle || listFull || !draft.trim()}
                title={unavailable ? '当前实例未开启录制库' : !fresh ? '录制状态待刷新就绪' : write.busy !== null ? '录制设置提交中，请稍候' : listFull ? '录制币种名单已满' : !draft.trim() ? '请先输入要加入录制的币种代码' : undefined}
              >加入录制</button>
              {draftError ? <span className="vl-note err" role="alert">{draftError}</span> : listFull ? <span className="muted">名单已满</span> : <span className="muted">代码按场所目录原样填写，区分大小写</span>}
            </form>
            {candidates.length ? <details className="vl-record-candidates">
              <summary>配对表里还没录的币种（{count(candidates.length)} 个）</summary>
              <div className="vl-record-candidate-list">
                {candidates.map(symbol => <label key={symbol} className="vl-check">
                  <input type="checkbox" checked={false} disabled={!canToggle || listFull} onChange={() => { void toggleSymbol(symbol, true); }} />
                  <span>{symbol}</span>
                  {write.busy === `symbol:${symbol}` ? <LoaderCircle className="spin" size={14} aria-hidden="true" /> : null}
                </label>)}
              </div>
            </details> : null}
          </div>
        </details> : <p className="vl-note">币种名单尚未生成：服务完成首次同步后，会把升级时在录的币种写成名单。</p>}
        {retentionSettable ? <div className="vl-record-retention">
          <form className="vl-record-add" onSubmit={submitRetention}>
            <strong>保留天数</strong>
            <input type="number" inputMode="numeric" min={minDays} max={maxDays} step={1} value={retentionDraft} placeholder={String(savedDays)} aria-label="逐笔录制保留天数"
              disabled={!canToggle || preview !== null} onChange={event => { setRetentionDraft(event.target.value); setRetentionError(null); }} />
            <button
              type="submit"
              className="button secondary"
              disabled={!canToggle || preview !== null || !retentionDraft.trim()}
              title={unavailable ? '当前实例未开启录制库' : !fresh ? '录制状态待刷新就绪' : write.busy !== null ? '录制设置提交中，请稍候' : preview !== null ? '请先确认或取消下方的缩短保留期预览' : !retentionDraft.trim() ? '请先输入保留天数' : undefined}
            >
              {write.busy === 'retention' && !preview ? <LoaderCircle className="spin" size={14} aria-hidden="true" /> : null}保存保留期
            </button>
            {retentionError ? <span className="vl-note err" role="alert">{retentionError}</span>
              : <span className="muted">当前 {count(savedDays)} 天，可设 {count(minDays)}–{count(maxDays)} 天；延长直接保存，缩短先预览会删除的数据，确认后才保存</span>}
          </form>
          {preview ? <Callout tone="warning">
            {retentionPreviewLines(preview, time).map(line => <p key={line}>{line}</p>)}
            <div className="vl-record-retention-actions">
              <button
                type="button"
                className="button danger"
                disabled={!canToggle || !preview.confirm}
                title={!canToggle ? '录制状态未就绪或正在提交' : !preview.confirm ? '缺少缩短保留期确认令牌，请重新预览' : undefined}
                onClick={confirmRetention}
              >
                {write.busy === 'retention' ? <LoaderCircle className="spin" size={14} aria-hidden="true" /> : null}确认缩短到 {count(preview.toDays)} 天
              </button>
              <button type="button" className="button secondary" disabled={write.busy === 'retention'} onClick={cancelRetention}>取消，不改保留期</button>
            </div>
          </Callout> : null}
        </div> : null}
        {write.message ? <div className="vl-record-feedback"><Callout tone={write.message.tone}>{write.message.text}</Callout></div> : null}
      </div> : null}
      <div className="vl-record-line"><strong>币种各腿与信号</strong><span>DEX 服务本次启动以来 · 跟踪 {count(record.legs)} 条腿</span></div>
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
        {policy ? <span>保留 {count(policy.retentionDays)} 天{typeof appliedMs === 'number' && appliedMs !== policy.retentionDays * 86_400_000
          ? `（写入端上次按 ${count(Math.round(appliedMs / 86_400_000))} 天清理，下次维护起按新值）` : ''}。库在用超过 {formatDbBytes(policy.maxBytes, 'iec')} 或磁盘可用低于 {formatDbBytes(policy.minFreeBytes, 'iec')} 时停写。</span> : <span>服务未提供保留期与保护阈值。</span>}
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
