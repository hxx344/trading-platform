// Switching modules on and off from the settings page (docs/module-switch.md). The page leaves the wanted states as an
// import request; the root helper rewrites config.json through the same undo / check / restart path as an import.
// A module with its own block (oil, options, …) and default-on toggleable modules (optionsIv, fundingArb, tokenRegime,
// capYt, dailyReport, replay, analytics) are switched off by naming them in `disabledModules`: blocks and keys stay
// where they are, so switching on again needs nothing imported. Existing flag-style default-on features keep their
// original form (`"news": false`). `varLighter` is not here: switching it installs or removes the DEX service, which
// only install.sh does. Kept free of anything but the contracts so the service and the helper both load it.
import { ContractError, exactKeys } from '../contracts.ts';
import {
  DISABLED_DEFAULT_MODULES,
  DISABLED_MODULE_KEYS,
  MODULE_CONFIG,
  type DisabledDefaultModule,
  type DisabledModuleKey,
  type ParkableModule,
} from './module-config.ts';

export type Json = Record<string, unknown>;
type ConfigFlagSwitchKey = Extract<(typeof MODULE_CONFIG)[number], { kind: 'flag'; label: string }>['key'];
type SwitchModuleEntry =
  | { readonly key: ParkableModule; readonly kind: 'parkable'; readonly label: string }
  | { readonly key: ConfigFlagSwitchKey; readonly kind: 'flag'; readonly label: string }
  | { readonly key: DisabledDefaultModule; readonly kind: 'toggle'; readonly label: string };

const SWITCH_MODULES: readonly SwitchModuleEntry[] = [
  ...MODULE_CONFIG.flatMap((module): SwitchModuleEntry[] => {
    if (!('label' in module)) return [];
    if (module.kind === 'parkable') return [{ key: module.key, kind: 'parkable', label: module.label }];
    return [{ key: module.key, kind: 'flag', label: module.label }];
  }),
  ...DISABLED_DEFAULT_MODULES.map((module): SwitchModuleEntry => ({
    key: module.id,
    kind: 'toggle',
    label: module.label,
  })),
];
export const SWITCH_KEYS = SWITCH_MODULES.map(module => module.key);
export type SwitchKey = typeof SWITCH_KEYS[number];
export type ModuleSwitches = Partial<Record<SwitchKey, boolean>>;

export const SWITCH_LABELS = Object.fromEntries(SWITCH_MODULES.map(({ key, label }) => [key, label])) as Record<SwitchKey, string>;

/** on: runs; off: switched off, settings kept; absent: never set up (it comes in through the workbench import). */
export interface ModuleState { key: SwitchKey; label: string; state: 'on' | 'off' | 'absent' }

/** Accepts either raw config.json objects or typed ServiceConfig without casts. */
export type ModuleStateSource = Json | {
  readonly secretsFile?: unknown;
  readonly oil?: unknown;
  readonly options?: unknown;
  readonly monitor?: unknown;
  readonly asset?: unknown;
  readonly news?: unknown;
  readonly varScreener?: unknown;
  readonly crossExKoru?: unknown;
  readonly disabledModules?: unknown;
};

const usesDisabledList = (key: SwitchKey): key is DisabledModuleKey => (DISABLED_MODULE_KEYS as readonly string[]).includes(key);
const parked = (config: ModuleStateSource): string[] => Array.isArray(config.disabledModules)
  ? config.disabledModules.filter((item: unknown): item is string => typeof item === 'string')
  : [];

/** The states as config.json has them (the raw file, or the parsed config: both carry the same keys). */
export function moduleStates(config: ModuleStateSource): ModuleState[] {
  const off = parked(config);
  return SWITCH_MODULES.map(entry => {
    if (entry.kind === 'parkable') {
      return { key: entry.key, label: entry.label, state: config[entry.key] === undefined ? 'absent' : off.includes(entry.key) ? 'off' : 'on' };
    }
    if (entry.kind === 'toggle') {
      return { key: entry.key, label: entry.label, state: off.includes(entry.key) ? 'off' : 'on' };
    }
    return { key: entry.key, label: entry.label, state: config[entry.key] === false ? 'off' : 'on' };
  });
}

/** What the page may ask for: at least one module, each to true (on) or false (off). */
export function parseModuleSwitches(raw: unknown): ModuleSwitches {
  let value: Json;
  try { value = exactKeys(raw, [], SWITCH_KEYS); } catch { throw new ContractError(400, 'import_modules', `modules 须为对象，只能包含 ${SWITCH_KEYS.join('、')}`); }
  const result: ModuleSwitches = {};
  for (const key of SWITCH_KEYS) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== 'boolean') throw new ContractError(400, 'import_modules', `modules.${key} 只能是 true 或 false`);
    result[key] = value[key];
  }
  if (Object.keys(result).length === 0) throw new ContractError(400, 'import_modules', '请至少选择一个要开启或关闭的模块');
  return result;
}

export interface SwitchChange { key: SwitchKey; label: string; on: boolean }
export interface SwitchPlan { config: Json; changes: SwitchChange[] }

/**
 * config.json with the wanted states; `changes` lists only what differs from now. Throws for a module that was never
 * set up: there is no block to switch on.
 */
export function planModuleSwitch(config: Json, wanted: ModuleSwitches): SwitchPlan {
  const next: Json = { ...config };
  const off = new Set(parked(config));
  const changes: SwitchChange[] = [];
  const now = new Map(moduleStates(config).map(item => [item.key, item.state]));
  for (const key of SWITCH_KEYS) {
    const on = wanted[key];
    if (on === undefined) continue;
    const state = now.get(key)!;
    if (state === 'absent') throw new Error(`${SWITCH_LABELS[key]}尚未配置，不能在这里${on ? '开启' : '关闭'}；请先用「从工作台导入」接入`);
    if ((state === 'on') === on) continue;
    changes.push({ key, label: SWITCH_LABELS[key], on });
    if (usesDisabledList(key)) { if (on) off.delete(key); else off.add(key); }
    else if (on) delete next[key];
    else next[key] = false;
  }
  // In the modules' own order whatever order they were switched in, so the same states always give the same file.
  const list = DISABLED_MODULE_KEYS.filter(key => off.has(key));
  if (list.length) next.disabledModules = list; else delete next.disabledModules;
  return { config: next, changes };
}

export const changesText = (changes: readonly SwitchChange[]): string =>
  [['开启', true] as const, ['关闭', false] as const].map(([verb, on]) => { const names = changes.filter(item => item.on === on).map(item => item.label); return names.length ? `${verb}${names.join('、')}` : ''; }).filter(Boolean).join('，');
