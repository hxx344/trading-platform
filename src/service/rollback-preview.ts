// 《目标版本回退兼容性只读预览》 (docs/update.md 第 5 节): for a target version, every rule of rollback-rules.ts that the
// rollback crosses, judged against what can be read without writing anything. Only reports: no file, database or
// service is changed and nothing is sent to a venue. Credential files are read for their field names only; values never
// reach the answer, a log or an error message.
import { lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { readBounded } from './handoff-file.ts';
import { compareVersions, readInstalledVersion } from './update-handoff.ts';
import { isVersion } from './update-legacy.ts';
import {
  CONFIG_KEY_SINCE, ROLLBACK_DATA_FILES, ROLLBACK_EARLIEST_TARGET, ROLLBACK_KNOWN_RELEASES, ROLLBACK_KNOWN_RELEASES_THROUGH,
  ROLLBACK_RULES, ROLLBACK_RULES_REVIEWED_THROUGH, type RollbackFacts, type RollbackRule,
} from './rollback-rules.ts';
import { ROLLBACK_VERDICTS, type RollbackItem, type RollbackPreview, type RollbackVerdict } from './rollback-preview-types.ts';

const MAX_FILE_BYTES = 1024 * 1024;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
/** The target is echoed back; anything longer or outside the version alphabet is cut so the answer never carries free text. */
const echo = (value: string): string => value.slice(0, 32).replace(/[^0-9A-Za-z.\-]/g, '?');
/** Config key names are echoed only when they look like identifiers; anything else is counted, not quoted. */
const KEY_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

export interface RollbackEvaluation {
  current: string;
  target: string;
  facts: RollbackFacts;
  rules?: readonly RollbackRule[];
  releases?: readonly string[];
  /** Newest tag of `releases`; only names the list in the unsupported reason. */
  knownThrough?: string;
  /** Newest version whose constraints were reviewed into `rules`; later versions crossed get an unknown item. */
  reviewedThrough?: string;
  configKeySince?: Readonly<Record<string, string>>;
  now?: number;
}

function judge(rule: RollbackRule, facts: RollbackFacts, target: string): RollbackItem {
  const base = { id: rule.id, before: rule.before, title: rule.title, detail: rule.detail, sources: rule.sources };
  if (!rule.when) return { ...base, verdict: rule.verdict, steps: rule.steps, evidence: [] };
  let check;
  // A condition that throws on an unexpected shape proves nothing: unknown, without the error text.
  try { check = rule.when(facts, { target }); } catch { check = { holds: null, evidence: ['状态结构无法识别'] }; }
  if (check.holds === true) return { ...base, verdict: rule.verdict, steps: rule.steps, evidence: check.evidence };
  if (check.holds === false) return { ...base, verdict: 'compatible', steps: [], evidence: check.evidence };
  return { ...base, verdict: 'unknown', steps: [...rule.steps, ...(rule.unknownHint ? [`人工核对：${rule.unknownHint}`] : [])], evidence: check.evidence };
}

/**
 * Every release rejects an unknown top-level config key. Keys of the table each have their own rule at the release that
 * added them; a key outside the table cannot be dated, so it is unknown rather than assumed to be accepted.
 */
function unlistedConfigKeys(facts: RollbackFacts, since: Readonly<Record<string, string>>, current: string): RollbackItem | null {
  if (!facts.config) return null;
  const keys = Object.keys(facts.config).filter(key => !Object.hasOwn(since, key));
  if (!keys.length) return null;
  const named = keys.filter(key => KEY_NAME.test(key)), other = keys.length - named.length;
  return {
    id: 'config-key-unlisted', before: current, verdict: 'unknown', title: 'config.json 有规则表未登记的顶层键',
    detail: '每个版本都拒绝不认识的顶层配置键；这些键不在规则表的版本对照里，无法判断目标版本是否认识',
    steps: ['人工核对目标版本的 src/service/config.ts 是否接受这些顶层键，不接受的先从 config.json 删掉'],
    evidence: [`顶层键 ${named.join('、')}${other ? `${named.length ? '，另有' : ''} ${other} 个非常规键名` : ''}`],
    sources: [{ file: 'src/service/config.ts', section: 'exactKeys(raw' }],
  };
}

export function evaluateRollback({ current, target: given, facts, rules = ROLLBACK_RULES, releases = ROLLBACK_KNOWN_RELEASES,
  knownThrough = ROLLBACK_KNOWN_RELEASES_THROUGH, reviewedThrough = ROLLBACK_RULES_REVIEWED_THROUGH, configKeySince = CONFIG_KEY_SINCE,
  now = Date.now() }: RollbackEvaluation): RollbackPreview {
  const target = given.trim();
  const unsupported = (reason: string): RollbackPreview => ({ supported: false, current: echo(current), target: echo(target), reviewedThrough, reason });
  if (!isVersion(current)) return unsupported('读不出执行面当前版本号，无法判断回退跨过哪些版本');
  if (!isVersion(target)) return unsupported('不是合法的版本号，应写成 vX.Y.Z（例如 v0.164.0）');
  const order = compareVersions(target, current);
  if (order === 0) return unsupported('目标版本就是当前版本，不需要回退');
  if (order > 0) return unsupported('目标版本比当前版本新；本预览只覆盖回退，升级请用「系统更新」');
  if (compareVersions(target, ROLLBACK_EARLIEST_TARGET) < 0) return unsupported(`早于 ${ROLLBACK_EARLIEST_TARGET} 的回退不在规则表范围内，按 docs/plan.md 第 7 节人工处理`);
  if (!releases.includes(target)) return unsupported(`${target} 不在已知正式版列表里（列表收录到 ${knownThrough}），不推测它的兼容性`);

  const crossed = rules
    .filter(rule => compareVersions(target, rule.before) < 0 && compareVersions(rule.before, current) <= 0)
    .sort((a, b) => compareVersions(b.before, a.before));
  const items = crossed.map(rule => judge(rule, facts, target));
  const unlisted = unlistedConfigKeys(facts, configKeySince, current);
  if (unlisted) items.unshift(unlisted);
  // Rules cover (target, reviewedThrough]; whatever of the crossed range lies past it was not reviewed one by one.
  const from = compareVersions(target, reviewedThrough) > 0 ? target : reviewedThrough;
  if (compareVersions(current, from) > 0) {
    items.unshift({
      id: 'unreviewed-range', before: current, verdict: 'unknown', title: '规则表尚未逐条核对的版本区间',
      detail: `规则逐条核对到 ${reviewedThrough}；${from} 之后到当前 ${current} 的回退约束没有逐条登记`,
      steps: [`人工核对 README「回退到旧版本」表、模块文档与 docs/reviews/ 里 ${from} 之后新增的回退前约束`], evidence: [],
      sources: [{ file: 'README.md', section: '回退到旧版本' }, { file: 'docs/update.md', section: '目标版本回退兼容性只读预览' }],
    });
  }
  const counts = Object.fromEntries(ROLLBACK_VERDICTS.map(verdict => [verdict, items.filter(item => item.verdict === verdict).length])) as Record<RollbackVerdict, number>;
  const overall = ROLLBACK_VERDICTS.find(verdict => verdict !== 'compatible' && counts[verdict] > 0) ?? 'compatible';
  return { supported: true, current, target, reviewedThrough, overall, counts, items, checkedAt: now };
}

/** Parsed JSON object of a regular file, or null; the parse error (which can quote the file) is dropped. */
function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    if (lstatSync(path).isSymbolicLink()) return null;
    const text = readBounded(path, MAX_FILE_BYTES);
    if (text === null) return null;
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch { return null; }
}

/** Only which fields the scalp entry has: the parsed object goes out of scope at once. */
export function readLiveKeysShape(file: string): RollbackFacts['liveKeys'] {
  try {
    if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return 'absent';
  } catch { return null; }
  const value = readJsonObject(file);
  if (!value) return null;
  const scalp = value.entropy_scalp;
  if (scalp === undefined) return { scalp: false, scalpMaster: false };
  if (!isRecord(scalp)) return null;
  // The old parser refuses the key itself, whatever its value.
  return { scalp: true, scalpMaster: Object.hasOwn(scalp, 'master') };
}

/**
 * Counts of trail from the DEX scalp view (ScalpLiveView of src/varlighter/views.ts, GET scalp with noFetch). Any pair
 * or position that does not have the expected shape makes the whole answer null: a count over a partly understood body
 * could miss the one trail position that matters.
 */
export function scalpTrailShape(body: unknown): RollbackFacts['scalp'] {
  if (!isRecord(body) || !isRecord(body.config) || !isRecord(body.config.pairs) || !Array.isArray(body.positions)) return null;
  const pairs = Object.values(body.config.pairs);
  if (!pairs.every(pair => isRecord(pair) && typeof pair.exit === 'string')) return null;
  if (!body.positions.every(position => isRecord(position) && isRecord(position.plan) && typeof position.plan.exit === 'string')) return null;
  const trailPairs = pairs.filter(pair => (pair as Record<string, unknown>).exit === 'trail').length;
  const trailPositions = body.positions.filter(position => ((position as Record<string, unknown>).plan as Record<string, unknown>).exit === 'trail').length;
  return { trailPairs, trailPositions };
}

export interface RollbackSources {
  /** Omitted by fixtures that do not have the original config path; config-dependent checks then stay unknown. */
  configPath?: string;
  dataDir: string;
  /** The DEX credential file when this process may read it; omitted when it lives in another service's private directory. */
  liveKeysFile?: string;
  /** Reads the DEX scalp view without outside fetches; the signal ends the read when the request is cancelled or times out. */
  scalpView?: (signal?: AbortSignal) => Promise<unknown>;
  /** Existing executor configuration only; does not open the native rules database. */
  nativeConfigured?: () => boolean;
  /** Whether the executor ledger still has a Hyperliquid account row; one indexed read, no rules database. */
  hyperliquidRegistered?: () => boolean;
  /** Same read for the page-configured native accounts. */
  okxPageRegistered?: () => boolean;
  asterRegistered?: () => boolean;
  bitgetRegistered?: () => boolean;
  gateRegistered?: () => boolean;
  lighterRegistered?: () => boolean;
  rhLighterRegistered?: () => boolean;
  hlXyzRegistered?: () => boolean;
}

export async function readRollbackFacts({
  configPath, dataDir, liveKeysFile, scalpView,
  nativeConfigured: readNativeConfigured,
  hyperliquidRegistered: readHyperliquidRegistered,
  okxPageRegistered: readOkxPageRegistered,
  asterRegistered: readAsterRegistered,
  bitgetRegistered: readBitgetRegistered,
  gateRegistered: readGateRegistered,
  lighterRegistered: readLighterRegistered,
  rhLighterRegistered: readRhLighterRegistered,
  hlXyzRegistered: readHlXyzRegistered,
}: RollbackSources, signal?: AbortSignal): Promise<RollbackFacts> {
  const config = configPath === undefined ? null : readJsonObject(configPath);
  const secretsFile = config && typeof config.secretsFile === 'string' && isAbsolute(config.secretsFile) ? config.secretsFile : null;
  const secrets = secretsFile ? readJsonObject(secretsFile) : null;
  let dataFiles: Record<string, boolean> | null = {};
  try {
    for (const name of ROLLBACK_DATA_FILES) {
      const entry = lstatSync(join(dataDir, name), { throwIfNoEntry: false });
      if (entry !== undefined && !entry.isFile()) throw new Error('non-regular data entry');
      dataFiles[name] = entry?.isFile() === true;
    }
  } catch { dataFiles = null; }
  let scalp: RollbackFacts['scalp'] = null;
  if (scalpView && !signal?.aborted) {
    try { scalp = scalpTrailShape(await scalpView(signal)); } catch { scalp = null; }
  }
  let nativeConfigured: boolean | null = null;
  if (readNativeConfigured) {
    try { nativeConfigured = readNativeConfigured(); } catch { nativeConfigured = null; }
  }
  // undefined：没有提供读库入口；null：提供了但读失败。
  const registered = (read: (() => boolean) | undefined): boolean | null | undefined => {
    if (!read) return undefined;
    try { return read(); } catch { return null; }
  };
  const hyperliquidRegistered = registered(readHyperliquidRegistered);
  const okxPageRegistered = registered(readOkxPageRegistered);
  const asterRegistered = registered(readAsterRegistered);
  const bitgetRegistered = registered(readBitgetRegistered);
  const gateRegistered = registered(readGateRegistered);
  const lighterRegistered = registered(readLighterRegistered);
  const rhLighterRegistered = registered(readRhLighterRegistered);
  const hlXyzRegistered = registered(readHlXyzRegistered);
  return {
    config, secretKeys: secrets ? Object.keys(secrets) : null,
    // Account names only, for the retired pairs' rule; the entries themselves go out of scope here.
    secretAccounts: secrets && isRecord(secrets.accounts) ? Object.keys(secrets.accounts) : null, dataFiles,
    liveKeys: liveKeysFile === undefined ? null : readLiveKeysShape(liveKeysFile), scalp, nativeConfigured,
    ...(hyperliquidRegistered === undefined ? {} : { hyperliquidRegistered }),
    ...(okxPageRegistered === undefined ? {} : { okxPageRegistered }),
    ...(asterRegistered === undefined ? {} : { asterRegistered }),
    ...(bitgetRegistered === undefined ? {} : { bitgetRegistered }),
    ...(gateRegistered === undefined ? {} : { gateRegistered }),
    ...(lighterRegistered === undefined ? {} : { lighterRegistered }),
    ...(rhLighterRegistered === undefined ? {} : { rhLighterRegistered }),
    ...(hlXyzRegistered === undefined ? {} : { hlXyzRegistered }),
  };
}

export interface RollbackPreviewViewOptions extends RollbackSources {
  /** Release root containing VERSION or package.json; the default is this checkout/package. */
  root?: string;
}

/**
 * The session-only view. "Current" is the executor's installed VERSION: control, market and DEX units are not compared
 * here (docs/update.md). An unreadable installed version is an unsupported answer, never an error carrying a path.
 */
export function createRollbackPreviewView({ root, ...sources }: RollbackPreviewViewOptions): (target: string, signal?: AbortSignal) => Promise<RollbackPreview> {
  return async (target, signal) => {
    let current = '';
    try { current = readInstalledVersion(root).version; } catch { /* evaluateRollback returns the unsupported reason */ }
    return evaluateRollback({ current, target, facts: await readRollbackFacts(sources, signal) });
  };
}
