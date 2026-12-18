import { useEffect, useRef, useState } from 'react';
import { useDialogGuard } from '../AppDialog.tsx';
import { askHelper, type HelperAnswer } from './import-request.ts';
import { STATE_TEXT, SWITCH_EFFECTS, switchBody, switchConfirm, switchable, type ModuleState } from './module-switch-form.ts';

// Switching modules on and off (docs/module-switch.md). The request goes to the same root helper as the workbench
// import: it rewrites config.json, checks it as the service account, restarts the service and puts the file back when
// the service does not come up on it. The service itself refuses to switch off a module with work in flight.

type Message = { tone: 'ok' | 'err' | 'muted'; text: string } | null;
interface SwitchAnswer extends HelperAnswer { modules?: ModuleState[] }

/** Shown where the service reports the switches (it has the helper's directory); `modules` comes with GET /api/status. */
export function ModuleSwitches({ modules, refresh, onChanged }: { modules: ModuleState[] | undefined; refresh: () => Promise<void>; onChanged: () => void }) {
  const dialog = useDialogGuard();
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<Message>(null);
  // The helper's answer is ahead of the next status read; it is dropped once the status has caught up.
  const [answered, setAnswered] = useState<ModuleState[] | null>(null);
  const waiting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setAnswered(null); }, [modules]);
  if (!modules) return null;
  const rows = answered ?? modules;

  const flip = async (item: ModuleState) => {
    const body = switchBody(item);
    if (!body || waiting.current) return;
    const question = switchConfirm(item);
    if (!await dialog.confirm(question.text, { title: question.title, confirmLabel: question.confirmLabel, ...(question.danger ? { tone: 'danger' as const } : {}) })) return;
    if (!dialog.isAlive() || !mounted.current || waiting.current) return;
    waiting.current = true; setBusy(item.key); setMessage(null);
    try {
      const answer = await askHelper<SwitchAnswer>(body, item.state === 'off' ? `正在开启${item.label}` : `正在关闭${item.label}`, {
        alive: () => mounted.current, progress: text => setMessage({ tone: 'muted', text }), recheck: '请稍后刷新页面查看模块状态',
      });
      if (!answer) return;
      setMessage({ tone: answer.phase === 'done' ? 'ok' : 'err', text: answer.message });
      if (answer.modules) setAnswered(answer.modules);
      onChanged();
    } catch (error) {
      if (mounted.current) setMessage({ tone: 'err', text: error instanceof Error ? error.message : String(error) });
    } finally {
      waiting.current = false;
      if (mounted.current) { setBusy(null); void refresh(); }
    }
  };

  return <section className="panel" id="moduleSwitches" aria-label="模块开关">
    <div className="section-head"><h2>模块开关</h2><span className="small-note">开启或关闭后本服务重启约半分钟</span></div>
    <div className="panel-body">
      <p className="muted">关闭的模块不再启动，配置与密钥保留在服务器上，随时可以重新开启。有未结束的任务、启用中的规则/告警/定时任务或实盘会话时不能关闭，页面会说明原因。未配置的模块先用上方「从工作台导入」接入。DEX 价差的启停要安装或卸载独立服务，MEV 套利、CEX 接针与资金费组合在各自页面启停，不在这里。</p>
      <div className="table-wrap"><table className="data module-switch-table" id="moduleSwitchTable">
        <thead><tr><th>模块与关闭后的影响</th><th>状态</th><th><span className="visually-hidden">操作</span></th></tr></thead>
        <tbody>{rows.map(item => <tr key={item.key} data-module={item.key} data-module-state={item.state}>
          <td className="module-switch-name">{item.label}<small>{SWITCH_EFFECTS[item.key]}</small></td>
          <td className={item.state === 'on' ? 'ok' : 'muted'}>{STATE_TEXT[item.state]}</td>
          <td>{switchable(item)
            ? <button type="button" className="button secondary" data-slot="button" data-module-switch={item.key} disabled={busy !== null} onClick={() => void flip(item)}>{busy === item.key ? '处理中…' : item.state === 'on' ? '关闭' : '开启'}</button>
            : <span className="muted">先导入</span>}</td>
        </tr>)}</tbody>
      </table></div>
      {message ? <p className={message.tone === 'err' ? 'message message-error' : message.tone} role={message.tone === 'err' ? 'alert' : 'status'} data-module-message>{message.text}</p> : null}
    </div>
  </section>;
}
