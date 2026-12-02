// What the running service checks before it hands a module switch to the root helper (docs/module-switch.md): a module
// that is switched off stops at the restart with whatever it has open, so one with orders, rules or a live session in
// flight is refused here, with the reason, rather than left without anyone watching it.
import { ContractError } from '../contracts.ts';
import { parseImportBody } from './import-channel.ts';
import { SWITCH_KEYS, type ModuleState, type SwitchKey } from './module-switch.ts';

/** Per module: why it cannot be switched off right now (empty: nothing in flight). Only modules that can be busy have one. */
export type ModuleProbes = Partial<Record<SwitchKey, () => string[]>>;

/** Throws 409 for a `modules` request that would switch off a busy module or names one never set up; other requests pass. */
export function guardModuleSwitch(body: unknown, states: readonly ModuleState[], probes: ModuleProbes): void {
  if (body === null || typeof body !== 'object' || (body as { action?: unknown }).action !== 'modules') return;
  const wanted = parseImportBody(body).modules ?? {};
  const now = new Map(states.map(item => [item.key, item]));
  const refused: string[] = [];
  for (const key of SWITCH_KEYS) {
    const on = wanted[key], state = now.get(key);
    if (on === undefined || !state) continue;
    if (state.state === 'absent') throw new ContractError(409, 'module_absent', `${state.label}尚未配置，请先用「从工作台导入」接入`);
    if (on || state.state !== 'on') continue;
    let reasons: string[];
    // A probe that fails is not "idle": the module stays on until its state can be read.
    try { reasons = probes[key]?.() ?? []; } catch (error) { reasons = [`无法确认是否有在途操作（${error instanceof Error ? error.message.slice(0, 120) : '读取失败'}）`]; }
    if (reasons.length) refused.push(`${state.label}：${reasons.join('；')}`);
  }
  if (refused.length) throw new ContractError(409, 'module_busy', `现在不能关闭，请先处理完再试。${refused.join('。')}`);
}
