// Version rules of the rollback compatibility preview (docs/update.md《目标版本回退兼容性只读预览》). Every README
// 「回退到旧版本」row has one rule here, plus the module-document and docs/reviews constraints the table leaves out; each
// cites a phrase that occurs verbatim in the cited file (test/rollback-preview.test.ts checks both directions and the
// phrases). Conditions look only at what the executor can read without writing: key names of config.json and the secrets
// file, whether files exist in its data directory, the DEX credential file's field names when readable, and the DEX scalp
// view. Business state that only a module's SQLite or the chain holds stays unknown, with the page or command that settles it.
import type { RollbackSource, RollbackVerdict } from './rollback-preview-types.ts';
import { DISABLED_DEFAULT_MODULE_KEYS, MODULE_KEYS } from './module-config.ts';

/** Only field names and existence: the preview never holds a credential value. */
export interface RollbackFacts {
  /** config.json parsed; null when it could not be read. */
  config: Record<string, unknown> | null;
  /** Top-level key names of the secrets file; null when it could not be read. */
  secretKeys: readonly string[] | null;
  /** Account names under the secrets file's `accounts` (names only); null or omitted when they could not be read. */
  secretAccounts?: readonly string[] | null;
  /** Whether each file in ROLLBACK_DATA_FILES exists in the executor data directory; null when the directory could not be read. */
  dataFiles: Readonly<Record<string, boolean>> | null;
  /** The DEX live-keys.json: absent, or which fields its entropy_scalp entry has; null when not readable from here. */
  liveKeys: 'absent' | { scalp: boolean; scalpMaster: boolean } | null;
  /** From the DEX scalp view: pairs configured with exit trail and open positions on trail; null when not readable. */
  scalp: { trailPairs: number; trailPositions: number } | null;
  /** Whether native-spread pairs are configured; omitted when this process cannot settle it. */
  nativeConfigured?: boolean | null;
  /** 执行器库里是否仍登记着 Hyperliquid 账户；读不到或没有提供时为 null / 缺省。 */
  hyperliquidRegistered?: boolean | null;
  /** 执行器库里是否仍登记着原生跨所的页面录入场所账户；口径同 hyperliquidRegistered。 */
  okxPageRegistered?: boolean | null;
  asterRegistered?: boolean | null;
  bitgetRegistered?: boolean | null;
  gateRegistered?: boolean | null;
  lighterRegistered?: boolean | null;
  rhLighterRegistered?: boolean | null;
  hlXyzRegistered?: boolean | null;
}

export const ROLLBACK_DATA_FILES = [
  'funding-settlements.sqlite', 'funding-arb.sqlite',
  'exdiv-bitget-koru.sqlite', 'exdiv-bitget-koru-accounts.json', 'exdiv-okx-koru.sqlite',
  'exdiv-arb.sqlite', 'exdiv-binance-account.json', 'exdiv-hl-account.json',
  'totp.json', 'security-audit.sqlite', 'l205-arbiter.sqlite', 'risk-control.sqlite',
  'crossex-koru-credentials.json', 'crossex-koru.sqlite', 'cex-wick-credentials.json', 'cex-wick-account.json',
  'aster-wick-credentials.json', 'aster-wick-account.json', 'aster-unwind.sqlite', 'mev-wallet.json', 'read-token.json',
  'apyx-wallet.json', 'apyx-exec.sqlite', 'apyx-vault-setup.json', 'apyx-flash-loop-wallet.json', 'apyx-flash-loop.sqlite',
  'hyperliquid-account.json', 'okx-account.json', 'aster-account.json', 'bitget-account.json',
  'gate-account.json', 'lighter-account.json', 'rh-lighter-account.json', 'hl-xyz-account.json',
] as const;

export interface RollbackCheck { holds: boolean | null; evidence: string[] }
export interface RollbackContext { target: string }

export interface RollbackRule {
  id: string;
  before: string;
  title: string;
  detail: string;
  /** The verdict when the condition holds (or always, without a condition). */
  verdict: Exclude<RollbackVerdict, 'unknown'>;
  steps: string[];
  /** Added to the steps when the condition cannot be settled read-only. */
  unknownHint?: string;
  when?: (facts: RollbackFacts, context: RollbackContext) => RollbackCheck;
  sources: RollbackSource[];
}

/**
 * The newest version whose rollback constraints were reviewed one by one into this table (README rows, module documents
 * and docs/reviews, see docs/update.md). A current version past it gets an unknown item for the unreviewed range.
 */
export const ROLLBACK_RULES_REVIEWED_THROUGH = 'v0.210.0';
/** The newest tag in ROLLBACK_KNOWN_RELEASES; independent of the rule review above. */
export const ROLLBACK_KNOWN_RELEASES_THROUGH = 'v0.421.0';
export const EXDIV_BITGET_KORU_IN = 'v0.368.0';
export const EXDIV_OKX_KORU_IN = 'v0.355.0';
export const CROSS_EX_MAKER_LEG_IN = 'v0.330.0';
export const CROSS_EX_MULTI_IN = 'v0.329.0';
export const CROSS_EX_MAKER_IN = 'v0.315.0';
export const DISABLED_DEFAULT_MODULES_IN = 'v0.313.0';
export const SECURITY_HARDENING_IN = 'v0.311.0';
export const CROSS_EX_RPI_IN = 'v0.307.0';
export const CROSS_EX_KORU_IN = 'v0.303.0';
/**
 * The first release supporting `"varLighter": "external"` standby coexistence with external prototype services (docs/dexspread.md).
 */
export const DEX_EXTERNAL_IN = 'v0.281.0';
/**
 * The first release with page-configured OKX account and the standalone Trading Accounts module (docs/native-spread.md).
 */
export const NATIVE_OKX_ACCOUNT_IN = 'v0.269.0';
/**
 * The first release with native-spread Gate / Lighter / Lighter RH / Hyperliquid XYZ venues (docs/native-spread.md).
 */
export const NATIVE_EXPANDED_VENUES_IN = 'v0.268.0';
/**
 * The first release with cex-wick (docs/cex-wick.md). Confirm against the actual release tag before pushing.
 */
export const CEX_WICK_IN = 'v0.259.0';
/**
 * The first release with the unified exdiv-arb module (docs/exdiv-arb.md).
 */
export const EXDIV_ARB_IN = 'v0.257.0';
/**
 * The first release without the ASTER pairs (docs/pair-removal.md). At release, check that this is the version the
 * removal actually ships in (and that ROLLBACK_KNOWN_RELEASES ends with it); if main moved on first, update both and
 * the README 「回退到旧版本」 row of the same version.
 */
export const PAIRS_RETIRED_IN = 'v0.244.0';
/** Rolling back before this goes by docs/plan.md 第 7 节, outside the table. */
export const ROLLBACK_EARLIEST_TARGET = 'v0.3.0';
/** Git version tags that failed CI/release gating and never published signed GitHub Release assets; excluded from ROLLBACK_KNOWN_RELEASES. */
export const ROLLBACK_UNPUBLISHED_TAGS: readonly string[] = (
  'v0.344.0,v0.350.0,v0.351.0,v0.351.1,v0.351.3,v0.351.4,v0.355.2,v0.357.0,v0.365.0,v0.371.2,v0.371.3,v0.386.0,v0.390.0,v0.390.3,v0.390.4,v0.391.1,v0.392.0,v0.393.0,v0.394.0,v0.400.0,v0.403.0,v0.409.1,v0.412.0,v0.412.1,v0.413.0,v0.414.0,v0.417.0,v0.420.0'
).split(',');
/** Published release tags up to ROLLBACK_KNOWN_RELEASES_THROUGH; a target not in this list is not supported. */
export const ROLLBACK_KNOWN_RELEASES: readonly string[] = ('v0.1.0,v0.2.0,v0.2.1,v0.3.0,v0.4.0,v0.4.1,v0.4.2,v0.4.3,v0.4.4,v0.5.0,v0.6.0,v0.7.0,v0.8.0,v0.8.1,v0.9.0,v0.10.0,v0.10.1,v0.11.0,v0.12.0,v0.13.0,v0.14.0,v0.15.0,v0.16.0,v0.17.0,v0.18.0,v0.19.0,v0.20.0,v0.21.0,v0.22.0,v0.23.0,v0.24.0,v0.25.0,v0.26.0,v0.27.0,v0.28.0,v0.29.0,v0.29.1,v0.29.2,v0.30.0,v0.31.0,v0.32.0,v0.33.0,v0.34.0,v0.35.0,v0.36.0,v0.37.0,v0.38.0,v0.39.0,v0.40.0,v0.41.0,v0.42.0,v0.43.0,v0.44.0,v0.45.0,v0.46.0,v0.47.0,v0.47.1,v0.48.0,v0.48.1,v0.49.0,v0.49.1,v0.49.2,v0.50.0,v0.51.0,v0.52.0,v0.52.1,v0.53.0,v0.54.0,v0.55.0,v0.56.0,v0.57.0,v0.58.0,v0.59.0,v0.60.0,v0.61.0,v0.62.0,v0.62.1,v0.63.0,v0.64.0,v0.64.1,v0.65.0,v0.66.0,v0.67.0,v0.67.1,v0.68.0,v0.68.1,v0.69.0,v0.69.1,v0.70.0,v0.70.1,v0.70.2,v0.71.0,v0.72.0,v0.72.1,v0.73.0,v0.74.0,v0.75.0,v0.76.0,v0.77.0,v0.78.0,v0.79.0,v0.79.1,v0.80.0,v0.80.1,v0.80.2,v0.80.3,v0.81.0,v0.82.0,v0.82.1,v0.82.2,v0.83.0,v0.84.0,v0.85.0,v0.86.0,v0.87.0,v0.88.0,v0.89.0,v0.90.0,v0.90.1,v0.91.0,v0.92.0,v0.92.1,v0.93.0,v0.94.0,v0.95.0,v0.96.0,v0.97.0,v0.98.0,v0.99.0,v0.100.0,v0.100.1,v0.101.0,v0.101.1,v0.101.2,v0.102.0,v0.103.0,v0.104.0,v0.105.0,v0.105.1,v0.106.0,v0.106.1,v0.106.2,v0.107.0,v0.108.0,v0.108.1,v0.109.0,v0.110.0,v0.110.1,v0.111.0,v0.111.1,v0.111.2,v0.112.0,v0.112.1,v0.112.2,v0.113.0,v0.114.0,v0.115.0,v0.116.0,v0.116.1,v0.117.0,v0.118.0,v0.119.0,v0.120.0,v0.121.0,v0.122.0,v0.123.0,v0.124.0,v0.125.0,v0.126.0,v0.126.1,v0.126.2,v0.127.0,v0.127.1,v0.128.0,v0.129.0,v0.130.0,v0.131.0,v0.132.0,v0.133.0,v0.134.0,v0.134.1,v0.135.0,v0.135.1,v0.136.0,v0.137.0,v0.137.1,v0.138.0,v0.139.0,v0.139.1,v0.140.0,v0.141.0,v0.142.0,v0.143.0,v0.144.0,v0.144.1,v0.145.0,v0.146.0,v0.147.0,v0.148.0,v0.149.0,v0.149.1,v0.150.0,v0.151.0,v0.151.1,v0.151.2,v0.152.0,v0.152.1,v0.153.0,v0.154.0,v0.154.1,v0.155.0,v0.156.0,v0.157.0,v0.158.0,v0.158.1,v0.158.2,v0.158.3,v0.159.0,v0.159.1,v0.159.2,v0.160.0,v0.160.1,v0.160.2,v0.161.0,v0.161.1,v0.161.2,v0.161.3,v0.161.4,v0.162.0,v0.162.1,v0.163.0,v0.163.1,v0.164.0,v0.165.0,v0.166.0,v0.166.1,v0.166.2,v0.167.0,v0.167.1,v0.168.0,v0.169.0,v0.169.1,v0.170.0,v0.171.0,v0.171.1,v0.172.0,v0.172.1,v0.173.0,v0.174.0,v0.175.0,v0.176.0,v0.177.0,v0.178.0,v0.179.0,v0.180.0,v0.181.0,v0.182.0,v0.183.0,v0.183.1,v0.184.0,v0.184.1,v0.185.0,v0.185.1,v0.186.0,v0.186.1,v0.186.2,v0.186.3,v0.187.0,v0.188.0,v0.189.0,v0.190.0,v0.191.0,v0.192.0,v0.192.1,v0.193.0,v0.194.0,v0.194.1,v0.195.0,v0.196.0,v0.196.1,v0.196.2,v0.196.3,v0.197.0,v0.197.1,v0.198.0,v0.198.1,v0.199.0,v0.199.1,v0.200.0,v0.201.0,v0.201.1,v0.202.0,v0.203.0,v0.203.1,v0.204.0,v0.205.0,v0.206.0,v0.206.1,v0.207.0,v0.208.0,v0.209.0,v0.209.1,v0.209.2,v0.210.0,v0.211.0,v0.211.1,v0.212.0,v0.212.1,v0.213.0,v0.214.0,v0.215.0,v0.216.0,v0.217.0,v0.218.0,v0.219.0,v0.219.1,v0.219.2,v0.219.3,v0.219.4,v0.219.5,v0.219.6,v0.220.0,v0.221.0,v0.222.0,v0.223.0,v0.223.1,v0.224.0,v0.224.1,v0.224.2,v0.225.0,v0.225.1,v0.226.0,v0.227.0,v0.227.1,v0.227.2,v0.228.0,v0.229.0,v0.229.1,v0.230.0,v0.230.1,v0.231.0,v0.232.0,v0.233.0,v0.234.0,v0.234.1,v0.235.0,v0.236.0,v0.236.1,v0.237.0,v0.238.0,v0.239.0,v0.240.0,v0.241.0,v0.242.0,v0.243.0,v0.243.1,v0.244.0,v0.245.0,v0.246.0,v0.247.0,v0.248.0,v0.249.0,v0.249.1,v0.250.0,v0.251.0,v0.252.0,v0.252.1,v0.252.2,v0.253.0,v0.254.0,v0.254.1,v0.255.0,v0.255.1,v0.256.0,v0.257.0,v0.257.1,v0.257.2,v0.257.3,v0.257.4,v0.258.0,v0.258.1,v0.258.2,v0.259.0,v0.259.1,v0.259.2,v0.260.0,v0.260.1,v0.261.0,v0.262.0,v0.262.1,v0.262.2,v0.263.0,v0.264.0,v0.265.0,v0.265.1,v0.265.2,v0.266.0,v0.267.0,v0.267.1,v0.268.0,v0.269.0,v0.269.1,v0.269.2,v0.270.0,v0.271.0,v0.272.0,v0.272.1,v0.272.2,v0.273.0,v0.273.1,v0.274.0,v0.274.1,v0.275.0,v0.276.0,v0.276.1,v0.276.2,v0.277.0,v0.278.0,v0.279.0,v0.280.0,v0.281.0,v0.281.1,v0.282.0,v0.283.0,v0.284.0,v0.284.1,v0.284.2,v0.285.0,v0.286.0,v0.287.0,v0.287.1,v0.288.0,v0.288.1,v0.288.2,v0.289.0,v0.290.0,v0.291.0,v0.292.0,v0.293.0,v0.294.0,v0.295.0,v0.296.0,v0.296.1,v0.297.0,v0.298.0,v0.299.0,v0.300.0,v0.301.0,v0.302.0,v0.302.1,v0.303.0,v0.303.1,v0.304.0,v0.304.1,v0.305.0,v0.306.0,v0.307.0,v0.307.1,v0.307.2,v0.308.0,v0.309.0,v0.310.0,v0.311.0,v0.312.0,v0.313.0,v0.313.1,v0.314.0,v0.315.0,v0.316.0,v0.316.1,v0.317.0,v0.317.1,v0.318.0,v0.318.1,v0.318.2,v0.319.0,v0.319.1,v0.320.0,v0.321.0,v0.321.1,v0.322.0,v0.322.1,v0.322.2,v0.323.0,v0.324.0,v0.325.0,v0.326.0,v0.326.1,v0.327.0,v0.328.0,v0.328.1,v0.328.2,v0.328.3,v0.328.4,v0.328.5,v0.329.0,v0.329.1,v0.329.2,v0.329.3,v0.330.0,v0.331.0,v0.332.0,v0.333.0,v0.334.0,v0.334.1,v0.334.2,v0.335.0,v0.336.0,v0.336.1,v0.337.0,v0.338.0,v0.339.0,v0.340.0,v0.341.0,v0.341.1,v0.342.0,v0.342.1,v0.343.0,v0.344.1,v0.344.2,v0.344.3,v0.344.4,v0.344.5,v0.345.0,v0.345.1,v0.345.2,v0.346.0,v0.346.1,v0.346.2,v0.347.0,v0.347.1,v0.348.0,v0.349.0,v0.351.2,v0.351.5,v0.351.6,v0.351.7,v0.351.8,v0.351.9,v0.351.10,v0.351.11,v0.352.0,v0.352.1,v0.352.2,v0.352.3,v0.352.4,v0.352.5,v0.353.0,v0.353.1,v0.353.2,v0.354.0,v0.354.1,v0.355.0,v0.355.1,v0.355.3,v0.355.4,v0.356.0,v0.357.1,v0.357.2,v0.357.3,v0.358.0,v0.358.1,v0.358.2,v0.359.0,v0.360.0,v0.361.0,v0.362.0,v0.363.0,v0.364.0,v0.365.1,v0.366.0,v0.367.0,v0.368.0,v0.369.0,v0.369.1,v0.370.0,v0.371.0,v0.371.1,v0.371.4,v0.372.0,v0.373.0,v0.373.1,v0.374.0,v0.374.1,v0.374.2,v0.375.0,v0.376.0,v0.377.0,v0.378.0,v0.378.1,v0.379.0,v0.379.1,v0.379.2,v0.380.0,v0.381.0,v0.381.1,v0.381.2,v0.382.0,v0.383.0,v0.384.0,v0.385.0,v0.386.1,v0.386.2,v0.387.0,v0.388.0,v0.388.1,v0.389.0,v0.389.1,v0.390.1,v0.390.2,v0.390.5,v0.391.0,v0.391.2,v0.391.3,v0.392.1,v0.392.2,v0.393.1,v0.394.1,v0.394.2,v0.395.0,v0.396.0,v0.397.0,v0.398.0,v0.398.1,v0.398.2,v0.399.0,v0.400.1,v0.401.0,v0.401.1,v0.402.0,v0.403.1,v0.404.0,v0.404.1,v0.405.0,v0.406.0,v0.407.0,v0.408.0,v0.408.1,v0.409.0,v0.409.2,v0.410.0,v0.411.0,v0.411.1,v0.411.2,v0.412.2,v0.413.1,v0.414.1,v0.414.2,v0.415.0,v0.416.0,v0.416.1,v0.417.1,v0.417.2,v0.418.0,v0.419.0,v0.420.1,v0.421.0').split(',');

/**
 * The first release whose top-level config.json check (exactKeys in src/service/config.ts) accepts each key, from
 * `git log -S` and `git grep <tag>` on src/service/config.ts and src/service/module-config.ts. Every release rejects a
 * top-level key it does not know, so a key newer than the target blocks; a key missing here is reported as unknown.
 */
export const CONFIG_KEY_SINCE: Readonly<Record<string, string>> = {
  secretsFile: 'v0.1.0', pairs: 'v0.1.0', port: 'v0.1.0', budget: 'v0.1.0', host: 'v0.4.0', oil: 'v0.8.0', summary: 'v0.10.0',
  options: 'v0.11.0', monitor: 'v0.12.0', asset: 'v0.12.0', watch: 'v0.47.0', ondo: 'v0.60.0', news: 'v0.72.0',
  varLighter: 'v0.80.0', mev: 'v0.84.0', varScreener: 'v0.149.0', disabledModules: 'v0.155.0', asterWick: 'v0.180.0', cexWick: CEX_WICK_IN, crossExKoru: CROSS_EX_KORU_IN,
};

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const readme = (row: string): RollbackSource => ({ file: 'README.md', section: `回退到旧版本 · ${row} 行` });
const src = (file: string, section: string): RollbackSource => ({ file, section });
const MODULE_ABSENT = (key: string) => `config.json 没有 ${key} 配置块，本条不涉及`;

/** Whether config.json has the key path; null when config.json was not read. */
function configHas(facts: RollbackFacts, path: readonly string[]): boolean | null {
  if (!facts.config) return null;
  let node: unknown = facts.config;
  for (const key of path) {
    if (!isRecord(node) || !Object.hasOwn(node, key)) return false;
    node = node[key];
  }
  return true;
}
const secretHas = (facts: RollbackFacts, key: string): boolean | null => facts.secretKeys ? facts.secretKeys.includes(key) : null;
const fileHas = (facts: RollbackFacts, name: string): boolean | null => facts.dataFiles ? facts.dataFiles[name] === true : null;

/** Holds when any of the named config paths or secret keys is present; unknown when some source is unreadable and none was found. */
function anyKey(facts: RollbackFacts, configPaths: readonly (readonly string[])[], secretKeys: readonly string[] = []): RollbackCheck {
  const evidence: string[] = [];
  let unknown = false;
  for (const path of configPaths) {
    const has = configHas(facts, path);
    if (has === null) unknown = true;
    else if (has) evidence.push(`config.json 含 ${path.join('.')}`);
  }
  for (const key of secretKeys) {
    const has = secretHas(facts, key);
    if (has === null) unknown = true;
    else if (has) evidence.push(`密钥文件含 ${key} 项`);
  }
  if (evidence.length) return { holds: true, evidence };
  if (unknown) return { holds: null, evidence: [`读不到${configPaths.length && facts.config === null ? ' config.json' : ''}${secretKeys.length && facts.secretKeys === null ? ' 密钥文件' : ''}，无法确认是否含 ${[...configPaths.map(path => path.join('.')), ...secretKeys].join('、')}`] };
  return { holds: false, evidence: [`未发现 ${[...configPaths.map(path => path.join('.')), ...secretKeys].join('、')}`] };
}

/**
 * Business state kept in a module's own database (unfinished tasks, rules, RFQs): unknown while the module is configured,
 * not concerned when its config block is absent.
 */
function moduleState(key: string, what: string): (facts: RollbackFacts) => RollbackCheck {
  return facts => {
    const has = configHas(facts, [key]);
    if (has === null) return { holds: null, evidence: ['读不到 config.json'] };
    if (!has) return { holds: false, evidence: [MODULE_ABSENT(key)] };
    return { holds: null, evidence: [`已配置 ${key}；${what}只在模块数据库里，预览不读业务库`] };
  };
}

/** Same as moduleState for a nested config block such as monitor.perpetual. */
function configBlockState(path: readonly string[], what: string): (facts: RollbackFacts) => RollbackCheck {
  return facts => {
    const has = configHas(facts, path);
    if (has === null) return { holds: null, evidence: ['读不到 config.json'] };
    if (!has) return { holds: false, evidence: [`config.json 没有 ${path.join('.')}，本条不涉及`] };
    return { holds: null, evidence: [`已配置 ${path.join('.')}；${what}只在模块数据库里，预览不读`] };
  };
}

/** Module state behind files of the executor data directory: unknown while any exists, not concerned when none does. */
function filesState(names: readonly string[], what: string): (facts: RollbackFacts) => RollbackCheck {
  return facts => {
    const found = names.map(name => [name, fileHas(facts, name)] as const);
    const present = found.filter(([, has]) => has === true).map(([name]) => name);
    if (present.length) return { holds: null, evidence: [`数据目录有 ${present.join('、')}；${what}只在模块数据库或链上，预览不读`] };
    if (found.some(([, has]) => has === null)) return { holds: null, evidence: ['读不到执行面数据目录'] };
    return { holds: false, evidence: [`数据目录没有 ${names.join('、')}，本条不涉及`] };
  };
}

const APYX_EXEC_FILES = ['apyx-wallet.json', 'apyx-exec.sqlite', 'apyx-vault-setup.json'] as const;
const APYX_FLASH_FILES = ['apyx-flash-loop-wallet.json', 'apyx-flash-loop.sqlite'] as const;
const apyxExecState = filesState(APYX_EXEC_FILES, 'CoW 挂单、apxUSD 持仓与 STRCUSDT 对冲');
const apyxFlashState = filesState(APYX_FLASH_FILES, 'Morpho 循环贷仓位与 STRCUSDT 空单');

function asterWickState(facts: RollbackFacts): RollbackCheck {
  const configured = anyKey(facts, [['asterWick']], ['asterWickBinance']);
  const files = filesState(['aster-wick-credentials.json', 'aster-wick-account.json'], '接针挂单与持仓')(facts);
  if (configured.holds === true) return { holds: null, evidence: [...configured.evidence, '接针挂单、持仓与在途回执只在 aster-wick.sqlite 和交易所里，预览不读'] };
  if (configured.holds === false && files.holds === false) return { holds: false, evidence: ['没有 Aster 接针配置或页面凭据文件，本条不涉及'] };
  return { holds: null, evidence: configured.holds === null ? [...configured.evidence, ...files.evidence] : files.evidence };
}

const dexEnabled = (facts: RollbackFacts): boolean | null =>
  facts.config ? facts.config.varLighter !== false && facts.config.varLighter !== 'external' : null;
const dexOffReason = (facts: RollbackFacts): string =>
  facts.config?.varLighter === 'external'
    ? 'config.json 写了 "varLighter": "external"，DEX 价差由外部原型接管'
    : 'config.json 写了 "varLighter": false，DEX 价差未启用';

function dexBusinessState(what: string): (facts: RollbackFacts) => RollbackCheck {
  return facts => {
    const enabled = dexEnabled(facts);
    if (enabled === false) return { holds: false, evidence: [dexOffReason(facts)] };
    if (enabled === null) return { holds: null, evidence: ['读不到 config.json，无法确认 DEX 价差是否启用'] };
    return { holds: null, evidence: [`DEX 价差默认或显式启用；${what}只在 DEX 服务的私有业务库里，预览不读`] };
  };
}

function mevBusinessState(facts: RollbackFacts): RollbackCheck {
  const configured = configHas(facts, ['mev']), wallet = fileHas(facts, 'mev-wallet.json');
  if (configured === false && wallet === false) return { holds: false, evidence: ['没有 MEV 配置块或页面热钱包文件'] };
  if (configured === null || wallet === null) return { holds: null, evidence: ['读不到 MEV 配置或数据目录'] };
  return { holds: null, evidence: ['MEV 已配置；合约部署、白名单、在途交易与任务状态只在 MEV 状态库或链上，预览不读'] };
}

/** Native-spread rules and tasks live in the executor ledger: unknown unless neither oil accounts nor native pairs exist. */
function nativeState(what: string): (facts: RollbackFacts) => RollbackCheck {
  return facts => {
    const oil = configHas(facts, ['oil']);
    if (oil === false && facts.nativeConfigured === false) return { holds: false, evidence: ['没有原油或原生跨所套利配置'] };
    if (oil === null || facts.nativeConfigured !== false) return { holds: null, evidence: [`无法只读确认是否存在${what}`] };
    return { holds: null, evidence: [`已配置原油执行账户；${what}只在执行器业务库里，预览不读`] };
  };
}

/**
 * 页面配置的原生跨所场所账户（Aster、Bitget）：账户文件还在，或执行器库里仍登记着该场所账户，即阻断。文件可以在账户
 * 正忙时被直接删掉（吊销），那时库里仍留着账户行与任务；读账户行失败时交人工核对，不报兼容。
 */
function nativeVenueAccount(name: string, file: string, registered: (facts: RollbackFacts) => boolean | null | undefined): (facts: RollbackFacts) => RollbackCheck {
  return facts => {
    const has = fileHas(facts, file), row = registered(facts);
    if (row === true && !has) return { holds: true, evidence: [`执行器库里仍登记着 ${name} 账户（数据目录没有或读不到 ${file}；通常是账户有未结束任务时文件被直接删除）`] };
    if (has === null) return { holds: null, evidence: [`读不到执行面数据目录，无法确认是否仍登记 ${name} 账户`] };
    if (has) return { holds: true, evidence: [`数据目录有 ${file}（${name} 账户未移除）`] };
    if (row === false) return { holds: false, evidence: [`数据目录没有 ${file}，执行器库里也没有登记 ${name} 账户`] };
    if (row === undefined && facts.nativeConfigured === false) return { holds: false, evidence: [`数据目录没有 ${file}，且未启用原生跨所套利`] };
    return { holds: null, evidence: [`数据目录没有 ${file}；读不到执行器库里是否还登记着 ${name} 账户`] };
  };
}
function nativeOkxPageAccount(facts: RollbackFacts): RollbackCheck {
  const has = fileHas(facts, 'okx-account.json'), row = facts.okxPageRegistered;
  const oil = facts.config && isRecord(facts.config.oil) && Array.isArray(facts.config.oil.accounts) ? facts.config.oil.accounts : null;
  const oilManagesOkx = Boolean(oil?.some(item => isRecord(item) && item.venue === 'okx'));
  if (row === true && !has) return { holds: true, evidence: ['执行器库里仍登记着页面配置的 OKX 账户（数据目录没有或读不到 okx-account.json；通常是账户有未结束任务时文件被直接删除）'] };
  if (row === true) return { holds: true, evidence: ['执行器库里仍登记着页面配置的 OKX 账户，且数据目录存在 okx-account.json'] };
  if (oilManagesOkx) {
    return {
      holds: false,
      evidence: [has ? 'OKX 由 config.json 的 oil 托管（数据目录残留的 okx-account.json 已被忽略，旧版本亦不读取，可自行清理）' : '数据目录没有 okx-account.json，OKX 由 config.json 的 oil 托管'],
    };
  }
  if (has === null) return { holds: null, evidence: ['读不到执行面数据目录，无法确认是否仍登记页面配置的 OKX 账户'] };
  if (has) return { holds: true, evidence: ['数据目录有 okx-account.json（页面配置的 OKX 账户未移除）'] };
  if (row === false) return { holds: false, evidence: ['数据目录没有 okx-account.json，执行器库里也没有页面配置的 OKX 账户'] };
  if (row === undefined && facts.nativeConfigured === false) return { holds: false, evidence: ['数据目录没有 okx-account.json，且未启用原生跨所套利'] };
  return { holds: null, evidence: ['数据目录没有 okx-account.json；读不到执行器库里是否还登记着页面配置的 OKX 账户'] };
}
function singleDataFile(name: string): (facts: RollbackFacts) => RollbackCheck {
  return facts => {
    const has = fileHas(facts, name);
    if (has === null) return { holds: null, evidence: ['读不到执行面数据目录'] };
    return has ? { holds: true, evidence: [`数据目录有 ${name}`] } : { holds: false, evidence: [`数据目录没有 ${name}`] };
  };
}
const readTokenFile = singleDataFile('read-token.json');

/** Account names echoed into the evidence: anything else is only counted. */
const PLAIN_ACCOUNT = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

/**
 * The retired ASTER pairs (docs/pair-removal.md): the release before the removal starts every pair of config.json and
 * refuses to start when one of its main / long / short accounts is missing from the secrets file. Names only.
 */
function retiredPairAccounts(facts: RollbackFacts): RollbackCheck {
  if (!facts.config) return { holds: null, evidence: ['读不到 config.json'] };
  if (!Object.hasOwn(facts.config, 'pairs')) return { holds: false, evidence: ['config.json 没有 pairs'] };
  const pairs = facts.config.pairs;
  if (!Array.isArray(pairs)) return { holds: true, evidence: ['config.json 的 pairs 不是列表，旧版本不接受'] };
  const names = new Set<string>();
  let malformed = 0;
  for (const pair of pairs) {
    const roles = isRecord(pair) ? [pair.main, pair.long, pair.short] : [];
    if (roles.length === 0 || !roles.every(name => typeof name === 'string' && name.length > 0)) { malformed += 1; continue; }
    for (const name of roles as string[]) names.add(name);
  }
  if (malformed) return { holds: true, evidence: [`config.json 的 pairs 有 ${malformed} 项缺少 main / long / short，旧版本不接受`] };
  if (names.size === 0) return { holds: false, evidence: ['config.json 的 pairs 为空'] };
  const known = facts.secretAccounts;
  if (!known) return { holds: null, evidence: [`读不到密钥文件的 accounts，无法确认 pairs 引用的 ${names.size} 个账户是否都在`] };
  const missing = [...names].filter(name => !known.includes(name));
  if (missing.length === 0) return { holds: false, evidence: [`pairs 引用的 ${names.size} 个账户都在密钥文件里`] };
  const shown = missing.filter(name => PLAIN_ACCOUNT.test(name)), other = missing.length - shown.length;
  const listed = [shown.length ? shown.join('、') : '', other ? `${other} 个非常规账户名` : ''].filter(Boolean).join('，另有 ');
  return { holds: true, evidence: [`密钥文件缺少 pairs 引用的账户：${listed}`] };
}

export const ROLLBACK_RULES: readonly RollbackRule[] = [
  {
    id: 'native-rule-maintenance', before: 'v0.421.0', verdict: 'manual', title: '原生规则维护、分时挂单与单腿操作',
    detail: '旧版无法接续新型规则授权，也无法确认单腿补齐或只减委托的完整上下文',
    steps: ['暂停新开仓并停止新型计划，逐原号核清挂单、撤单、已成量对冲、单腿补齐和减仓',
      '在原生跨所页核对两所实仓，处理或移交残腿并保留账本后再回退'],
    unknownHint: '在原生跨所页逐条核对已暂停的规则和在途单腿委托',
    when: nativeState('暂停改参、分时挂单或单腿处置任务'),
    sources: [src('docs/native-spread.md', '规则维护、分时挂单与单腿操作')],
  },
  {
    id: 'crossex-conditional-exit', before: 'v0.421.0', verdict: 'manual', title: 'CrossEx 通用条件退出',
    detail: '旧版不识别普通组合的条件触发、只减授权及到期时间',
    steps: ['逐组停止条件退出，按原号核清在途委托和对冲，处理或移交残腿，核实两腿实仓和 ADL 状态后保留账本回退'],
    unknownHint: '在 CrossEx 逐组核对待触发和已触发的条件退出',
    when: filesState(['crossex-koru.sqlite'], 'CrossEx 条件退出账本'),
    sources: [src('docs/crossex.md', '通用条件退出')],
  },
  {
    id: 'exdiv-bitget-koru', before: EXDIV_BITGET_KORU_IN, verdict: 'manual', title: '除息 Bitget 跨所四腿与海力士护盾',
    detail: 'v0.367.0 及更早版本不含 Bitget 50× 四腿子引擎，无法管理四腿持仓、在途委托及旧 OKX 隔离账本',
    steps: [
      '在 #/exdiv-arb/bitget-koru 停用在途任务，只减平清全部四腿仓位并核清 attention 与远端零挂单',
      '备份并保留 exdiv-bitget-koru.sqlite、exdiv-bitget-koru-accounts.json 与历史 exdiv-okx-koru.sqlite，不得回到旧执行器处置旧账',
    ],
    unknownHint: '在 #/exdiv-arb/bitget-koru 核对四腿持仓、未决委托及旧 OKX 隔离状态',
    when: filesState(['exdiv-bitget-koru.sqlite', 'exdiv-bitget-koru-accounts.json', 'exdiv-okx-koru.sqlite'], 'Bitget 跨所四腿持仓、在途委托、专户池与旧 OKX 隔离账本'),
    sources: [src('docs/exdiv-arb.md', '替换单所 OKX KORU 为 Bitget 50× 跨所四腿 + 海力士保证金护盾')],
  },
  {
    id: 'funding-history-blocks', before: 'v0.367.0', verdict: 'manual', title: '资金费历史压缩格式',
    detail: '旧版无法直接读取压缩的结算归档与套利样本。普通格式无需转换。',
    steps: ['停服备份，使用新版工具 sudo -u trading-platform node /opt/trading-platform/current/src/service/sqlite-maintenance.ts /var/lib/trading-platform --unpack',
      '确认两库均成功解包或已是普通表后再回退。已删除的接针录制只能从另存备份恢复。'],
    unknownHint: '核实两座历史库是否使用过 --pack，并按实际数据目录调整命令。',
    when: filesState(['funding-settlements.sqlite', 'funding-arb.sqlite'], '资金费历史存储格式'),
    sources: [readme('v0.367.0'), src('docs/funding-arb.md', '必须确认两库已成功解包才切回旧程序')],
  },
  {
    id: 'crossex-aster', before: 'v0.416.0', verdict: 'manual', title: 'CrossEx Aster 永续双腿交易',
    detail: '旧版仅能查看 Aster 行情，无法接管委托和持仓，也无法加载含 Aster 的附加组合',
    steps: ['暂停含 Aster 的任务和自动操作，按原号核清在途委托、残腿与持仓',
      '逐组确认空仓，并移除含 Aster 的空闲组合与收藏，保留账本后回退'],
    unknownHint: '在 CrossEx 组合工作台逐组核对 Aster 任务和持仓',
    when: filesState(['crossex-koru.sqlite'], 'CrossEx Aster 组合账本'),
    sources: [src('docs/crossex.md', 'Aster USDT 永续双腿交易')],
  },
  {
    id: 'crossex-lighter', before: 'v0.394.1', verdict: 'manual', title: 'CrossEx Lighter 永续双腿交易',
    detail: '旧版无法接管 Lighter 委托和持仓，保留含 Lighter 的附加组合可能导致启动失败',
    steps: ['暂停含 Lighter 的任务和自动操作，按原号核清全部在途委托、残腿和持仓',
      '确认相关组合均已空仓，再移除全部含 Lighter 的空闲组合及收藏，保留账本后回退'],
    unknownHint: '到 CrossEx 组合工作台逐组核对 Lighter 任务与持仓',
    when: filesState(['crossex-koru.sqlite'], 'CrossEx Lighter 组合账本'),
    sources: [src('docs/crossex.md', 'Lighter USDC 永续双腿交易')],
  },
  {
    id: 'crossex-portfolio', before: 'v0.392.1', verdict: 'manual', title: 'CrossEx 多配对分仓与并发计划',
    detail: '旧版只能识别主组合，不能接管其他组持仓、原单、授权和预留',
    steps: ['停止全部组合，逐组核清委托并确认账本及现场均空仓', '备份凭据、账本及其 WAL，移除连接后再回退。保留备份，旧版不得接管分仓账本',
      '若有当日调仓新增额或尝试次数，须等到下一个纽约交易日再回退，旧程序不能读取分组预算'],
    unknownHint: '请核对 CrossEx 组合状态与全部实仓',
    when: filesState(['crossex-koru.sqlite'], 'CrossEx 多配对持仓账本'),
    sources: [src('docs/crossex.md', '同 UID 多配对持仓、并发执行与共享合约')],
  },
  {
    id: 'exdiv-okx-koru', before: EXDIV_OKX_KORU_IN, verdict: 'manual', title: '除息 OKX 原生 1:3 双腿账本',
    detail: 'v0.354.1 及更早版本不认识 exdiv-okx-koru.sqlite，无法核对或隔离历史 OKX EWY/KORU 持仓与未决单',
    steps: ['确认 OKX 专户池已无残留 EWY/KORU 持仓、挂单与未决委托，并备份 exdiv-okx-koru.sqlite'],
    unknownHint: '核实 exdiv-okx-koru.sqlite 与对应 OKX 账户是否已清仓且无未决委托',
    when: filesState(['exdiv-okx-koru.sqlite'], 'OKX 除息双腿持仓与在途委托'),
    sources: [src('docs/exdiv-arb.md', 'OKX 原生 1:3 二期（历史已替换，保留记录）')],
  },
  {
    id: 'crossex-korea-orders', before: 'v0.344.1', verdict: 'manual', title: 'CrossEx KORU/EWY 条件与调仓任务',
    detail: '旧版不识别条件开平、配比复核及调仓限额，可能在恢复后失去保护',
    steps: ['关闭自动调仓并停止所有条件计划，核清委托和两腿持仓，完成平仓或人工交接', '旧版禁止恢复新版本计划'],
    unknownHint: '请核对组合任务、自动调仓与残腿',
    when: filesState(['crossex-koru-credentials.json', 'crossex-koru.sqlite'], 'CrossEx 条件计划与自动调仓'),
    sources: [src('docs/crossex.md', 'Binance KORU 空与 Gate EWY 多 1:3 交易完善（R3，2026-12-20）')],
  },
  {
    id: 'crossex-maker-leg-b', before: CROSS_EX_MAKER_LEG_IN, verdict: 'manual', title: 'CrossEx 反向挂单腿（makerLeg: B）任务',
    detail: 'v0.329.3 及更早版本默认主腿（legA）做 Maker 挂单，不识别 plan.makerLeg: "B" 及对应 cx- 反向挂单/逆向对冲任务',
    steps: ['在 CrossEx 页面停止全部 makerLeg 为 B 的 Maker/RPI 任务（含暂停与待核对），核清在途 cx- 挂单、对冲与持仓', '确认无反向挂单未决任务后保留 crossex-koru.sqlite 即可无损回退至 v0.329.3'],
    unknownHint: '在 CrossEx 页面核对是否存在挂单腿为对冲腿（legB）的在途/待核任务',
    when: filesState(['crossex-koru-credentials.json', 'crossex-koru.sqlite'], 'CrossEx 反向挂单腿任务与未决委托'),
    sources: [src('docs/crossex.md', 'CrossEx 委托面板双边可选 Maker 挂单与 RPI 智能默认（2026-12-20，R3，回滚 v0.329.3）')],
  },
  {
    id: 'crossex-multi-pair-rebalance', before: CROSS_EX_MULTI_IN, verdict: 'manual', title: 'CrossEx 通用双腿组合与自动调仓',
    detail: 'v0.328.5 及更早版本仅管理 GATE/BINANCE/OKX 三个 KORU 合约，不认识非 KORU 持仓（ownedBySymbol）、cx- 前缀未决任务及自动调仓开关',
    steps: ['在 CrossEx 页面关闭自动调仓开关，停止全部 cx- 前缀任务与在途调仓委托，平仓或人工核清全部非 KORU 持仓', '仅剩旧 3 个 KORU 合约持仓时保留 crossex-koru.sqlite 即可无损回退至 v0.328.5'],
    unknownHint: '在 CrossEx 页面核对是否存在非 KORU 持仓、cx- 任务、cx-reb- 待核委托或已开启的自动调仓',
    when: filesState(['crossex-koru-credentials.json', 'crossex-koru.sqlite'], 'CrossEx 通用双腿组合持仓与自动调仓'),
    sources: [src('docs/crossex.md', '通用跨所双腿组合与精简自动调仓合入（2026-12-19，R3，回滚 v0.328.5）')],
  },
  {
    id: 'crossex-maker-jobs', before: CROSS_EX_MAKER_IN, verdict: 'manual', title: 'CrossEx 普通 Maker 任务与未决委托',
    detail: 'v0.314.0 及更早版本不认识普通 Maker 任务模式，无法继续或核对在途普通 Maker 挂单与对冲',
    steps: ['在 CrossEx 页面停止所有普通 Maker 任务（含暂停与待核对任务），核清全部委托、成交和双腿归属并处理残腿', '保留专用连接与 crossex-koru.sqlite 即可回退'],
    unknownHint: '在 CrossEx 页面核对是否存在普通 Maker 模式任务或未决委托',
    when: filesState(['crossex-koru-credentials.json', 'crossex-koru.sqlite'], 'CrossEx 普通 Maker 任务与挂单'),
    sources: [src('docs/crossex.md', '普通 Maker 挂单 + 空腿 IOC（2026-12-18，R3，回滚 v0.314.0）')],
  },
  {
    id: 'disabled-default-modules', before: DISABLED_DEFAULT_MODULES_IN, verdict: 'blocking', title: '模块开关中的新增默认启用模块成员',
    detail: 'v0.312.0 及更早版本的 disabledModules 仅接受 oil、options、monitor、asset，写入新增 7 个默认模块键会在配置检查阶段失败',
    steps: ['在「设置 → 模块开关」重新开启已停用的默认启用模块（optionsIv、fundingArb、tokenRegime、capYt、dailyReport、replay、analytics），或从 config.json 的 disabledModules 删去这些成员'],
    when: facts => {
      if (!facts.config) return { holds: null, evidence: ['读不到 config.json'] };
      const raw = facts.config.disabledModules;
      if (raw === undefined) return { holds: false, evidence: ['config.json 未设置 disabledModules'] };
      if (!Array.isArray(raw)) return { holds: null, evidence: ['config.json 的 disabledModules 不是列表'] };
      const added = new Set<string>(DISABLED_DEFAULT_MODULE_KEYS);
      const found = raw.filter((item): item is string => typeof item === 'string' && added.has(item));
      return found.length
        ? { holds: true, evidence: [`config.json disabledModules 含 ${found.join('、')}`] }
        : { holds: false, evidence: ['config.json disabledModules 不含 v0.313.0 新增默认启用模块键'] };
    },
    sources: [src('docs/module-switch.md', 'Wave 4 扩围回滚至 v0.312.0')],
  },
  {
    id: 'security-totp-2fa', before: SECURITY_HARDENING_IN, verdict: 'manual', title: 'TOTP 两步验证与高危二次校验',
    detail: 'v0.310.0 及更早版本忽略 totp.json，登录与高危写接口将退回单密码模式且不再要求两步验证',
    steps: ['确认回退期间接受退回单密码登录与无二次校验模式，或先在「设置 → 安全加固与密钥轮换」关闭 2FA 并妥善归档 totp.json'],
    when: singleDataFile('totp.json'),
    sources: [src('docs/security-audit.md', '回退旧版本后忽略新增的 `totp.json` 与 `security-audit.sqlite`')],
  },
  {
    id: 'security-audit-db', before: SECURITY_HARDENING_IN, verdict: 'manual', title: '安全审计流水与持久化防爆破策略',
    detail: 'v0.310.0 及更早版本不读取 security-audit.sqlite，回退期间不执行持久化防爆破、未开 2FA 密码二次校验与哈希链审计记录',
    steps: ['如需留存审计证据，回退前先在「操作审计」页导出或备份 security-audit.sqlite，并确认回退期间的安全策略降级'],
    unknownHint: '在「设置 → 安全加固与密钥轮换」与「操作审计」页核对二次校验策略及需归档的审计流水',
    when: filesState(['security-audit.sqlite'], '持久防爆破限速、密码二次校验策略与审计哈希链'),
    sources: [src('docs/security-audit.md', '回退旧版本后忽略新增的 `totp.json` 与 `security-audit.sqlite`')],
  },
  {
    id: 'l205-arbiter-quotas', before: SECURITY_HARDENING_IN, verdict: 'manual', title: 'L205 跨策略名义配额与统一占用仲裁',
    detail: 'v0.310.0 及更早版本忽略 l205-arbiter.sqlite，不执行跨策略三档名义配额上限与 7 域统一占用互锁',
    steps: ['核清共享账户上的在途开仓任务，确认回退后无需依赖 L205 跨策略名义配额拦截'],
    unknownHint: '在总览页或 GET /api/risk/l205 核对是否配置了跨策略名义配额及活跃预留',
    when: filesState(['l205-arbiter.sqlite'], '跨策略名义配额与预留槽位'),
    sources: [src('docs/l205-arbiter.md', '旧版完全忽略 `<data-dir>/l205-arbiter.sqlite`')],
  },
  {
    id: 'risk-control-kill-switch', before: SECURITY_HARDENING_IN, verdict: 'manual', title: '总览驾驶舱与一键全局急停记录',
    detail: 'v0.310.0 及更早版本不含总览驾驶舱与一键全局急停入口，且忽略 risk-control.sqlite',
    steps: ['确认无未核清的全局急停异常模块，必要时备份 risk-control.sqlite；回退后需在各策略页分别暂停或撤单'],
    unknownHint: '在总览页核对近期急停记录中是否有未确认停机的策略模块',
    when: filesState(['risk-control.sqlite'], '总览驾驶舱全局急停记录'),
    sources: [src('docs/global-risk.md', '数据目录残留的 `risk-control.sqlite` 不被旧版本读取')],
  },
  {
    id: 'crossex-rpi-jobs', before: CROSS_EX_RPI_IN, verdict: 'manual', title: 'CrossEx Gate RPI 挂单与增量 IOC 任务',
    detail: 'v0.306.0 及更早版本不支持 RPI 挂单与空腿 IOC 增量对冲，无法管理 RPI 活单与对冲残腿',
    steps: ['在 CrossEx 页面停止 RPI 任务、核清两腿全部在途委托与归属并完成交接', '保留 crossex-koru.sqlite 即可回退'],
    unknownHint: '在 CrossEx 页面核对是否存在 RPI 模式任务、在途 IOC 或残腿',
    when: filesState(['crossex-koru-credentials.json', 'crossex-koru.sqlite'], 'CrossEx RPI 活单与 IOC 对冲'),
    sources: [src('docs/crossex.md', 'Gate RPI 挂单 + 空腿 IOC（2026-12-18，R3，回滚 v0.306.0）')],
  },
  {
    id: 'dex-external-config', before: DEX_EXTERNAL_IN, verdict: 'blocking', title: 'DEX 外部接管开关 varLighter: "external"',
    detail: 'v0.280.0 及更早版本只接受 boolean 类型的 varLighter，写为 "external" 时配置检查失败',
    steps: ['确认外部原型机仍需接管或停用 DEX：把 config.json 的 varLighter 改为 false（若已停用原型并交回平台托管则删掉 varLighter）', '涉及屏蔽过 trading-platform-dex.service 的机器，用当前或更新的安装器执行回退'],
    when: facts => {
      if (!facts.config) return { holds: null, evidence: ['读不到 config.json'] };
      return facts.config.varLighter === 'external'
        ? { holds: true, evidence: ['config.json 写了 "varLighter": "external"'] }
        : { holds: false, evidence: ['config.json 未将 varLighter 设为 "external"'] };
    },
    sources: [readme(DEX_EXTERNAL_IN), src('docs/dexspread.md', '88. 外部实盘原型接管与平台待机共存')],
  },
  {
    id: 'native-amount-ladder', before: 'v0.271.0', verdict: 'blocking', title: '原生跨所金额梯度规则',
    detail: '旧版无法继续按金额分档开平仓。在途任务核对后停止，剩余仓位需人工处理。',
    steps: ['停止原生跨所金额梯度规则', '核实两所委托及仓位，结清在途和余仓后再回退'],
    unknownHint: '在「原生跨所套利」页核对金额梯度规则与执行任务',
    when: nativeState('金额梯度规则或在途任务'),
    sources: [readme('v0.271.0'), src('docs/native-spread.md', '常规回退先停止梯度规则')],
  },
  {
    id: 'native-okx-account', before: NATIVE_OKX_ACCOUNT_IN, verdict: 'blocking', title: '原生跨所页面 OKX 账户',
    detail: 'v0.268.0 及更早版本不读 okx-account.json，未在 config.json oil 中配置 OKX 时不会挂载 OKX 连接器，库里残留的页面 OKX 账户和在途任务将无法核对',
    steps: ['停止所有含 OKX 的原生自动规则', '在任务进度与 OKX 上核实并结清在途单和两腿持仓', '在「交易账户」页移除页面配置的 OKX 账户（原油静态托管的 OKX 无需移除）'],
    unknownHint: '在「交易账户」页查看 OKX 账户卡片，并在「原生跨所套利」页核对自动规则与在途任务',
    when: nativeOkxPageAccount,
    sources: [readme(NATIVE_OKX_ACCOUNT_IN), src('docs/native-spread.md', '回退前先停止所有含 OKX 的原生自动规则')],
  },
  {
    id: 'native-gate', before: NATIVE_EXPANDED_VENUES_IN, verdict: 'blocking', title: '原生跨所 Gate 场所',
    detail: 'v0.267.1 及更早版本的 parseBinding 不认 gate，库里留着该场所的账户或任务时旧版读到会报错',
    steps: ['停止所有含 Gate 的原生自动规则', '在任务进度与 Gate 上核实并结清在途单和两腿持仓', '在「交易账户」页移除 Gate 账户'],
    unknownHint: '在「交易账户」页查看 Gate 账户卡片，并在「原生跨所套利」页核对自动规则与在途任务',
    when: nativeVenueAccount('Gate', 'gate-account.json', facts => facts.gateRegistered),
    sources: [readme(NATIVE_EXPANDED_VENUES_IN), src('docs/native-spread.md', '回退前必须停止所有含这 4 所的自动规则')],
  },
  {
    id: 'native-lighter', before: NATIVE_EXPANDED_VENUES_IN, verdict: 'blocking', title: '原生跨所 Lighter 场所',
    detail: 'v0.267.1 及更早版本的 parseBinding 不认 lighter，库里留着该场所的账户或任务时旧版读到会报错',
    steps: ['停止所有含 Lighter 的原生自动规则', '在任务进度与 Lighter 上核实并结清在途单和两腿持仓', '在「交易账户」页移除 Lighter 账户'],
    unknownHint: '在「交易账户」页查看 Lighter 账户卡片，并在「原生跨所套利」页核对自动规则与在途任务',
    when: nativeVenueAccount('Lighter', 'lighter-account.json', facts => facts.lighterRegistered),
    sources: [readme(NATIVE_EXPANDED_VENUES_IN), src('docs/native-spread.md', '回退前必须停止所有含这 4 所的自动规则')],
  },
  {
    id: 'native-rh-lighter', before: NATIVE_EXPANDED_VENUES_IN, verdict: 'blocking', title: '原生跨所 Lighter RH 场所',
    detail: 'v0.267.1 及更早版本的 parseBinding 不认 rh-lighter，库里留着该场所的账户或任务时旧版读到会报错',
    steps: ['停止所有含 Lighter RH 的原生自动规则', '在任务进度与 Lighter RH 上核实并结清在途单和两腿持仓', '在「交易账户」页移除 Lighter RH 账户'],
    unknownHint: '在「交易账户」页查看 Lighter RH 账户卡片，并在「原生跨所套利」页核对自动规则与在途任务',
    when: nativeVenueAccount('Lighter RH', 'rh-lighter-account.json', facts => facts.rhLighterRegistered),
    sources: [readme(NATIVE_EXPANDED_VENUES_IN), src('docs/native-spread.md', '回退前必须停止所有含这 4 所的自动规则')],
  },
  {
    id: 'native-hl-xyz', before: NATIVE_EXPANDED_VENUES_IN, verdict: 'blocking', title: '原生跨所 Hyperliquid XYZ 场所',
    detail: 'v0.267.1 及更早版本的 parseBinding 不认 hl-xyz，库里留着该场所的账户或任务时旧版读到会报错',
    steps: ['停止所有含 Hyperliquid XYZ 的原生自动规则', '在任务进度与 Hyperliquid XYZ 上核实并结清在途单和两腿持仓', '在「交易账户」页移除 Hyperliquid XYZ 账户'],
    unknownHint: '在「交易账户」页查看 Hyperliquid XYZ 账户卡片，并在「原生跨所套利」页核对自动规则与在途任务',
    when: nativeVenueAccount('Hyperliquid XYZ', 'hl-xyz-account.json', facts => facts.hlXyzRegistered),
    sources: [readme(NATIVE_EXPANDED_VENUES_IN), src('docs/native-spread.md', '回退前必须停止所有含这 4 所的自动规则')],
  },
  {
    id: 'crossex-koru-config', before: CROSS_EX_KORU_IN, verdict: 'blocking', title: 'CrossEx KORU 开关',
    detail: '旧版本不能识别 config.json 中的 crossExKoru 键',
    steps: ['先结清 CrossEx 任务与持仓，再从 config.json 移除 crossExKoru'],
    when: facts => anyKey(facts, [['crossExKoru']]),
    sources: [readme(CROSS_EX_KORU_IN), src('docs/crossex.md', '移除新开关键')],
  },
  {
    id: 'crossex-koru-page', before: CROSS_EX_KORU_IN, verdict: 'manual', title: 'CrossEx KORU 实盘委托与持仓',
    detail: '旧版本不再管理本模块订单与持仓',
    steps: ['停止计划、核清未决委托和两腿，完成平仓或人工交接，再移除连接'],
    unknownHint: '在 CrossEx 页面核对专用连接、委托和持仓',
    when: filesState(['crossex-koru-credentials.json', 'crossex-koru.sqlite'], 'CrossEx KORU 在途委托与持仓'),
    sources: [readme(CROSS_EX_KORU_IN), src('docs/crossex.md', '完成平仓或人工交接')],
  },
  {
    id: 'cex-wick-config', before: CEX_WICK_IN, verdict: 'blocking', title: 'CEX 接针配置与密钥块',
    detail: '旧版本不认识 config.json cexWick 及 secrets.json cexWickGate / cexWickBitget / cexWickBinance，配置检查失败',
    steps: ['当前版本已下线「CEX 接针」页；如需核对旧实盘持仓可先回退至 v0.325.0 或直接在 Gate / Bitget / Binance 核实无剩余挂单与持仓', '删去 config.json 的 cexWick 与 secrets.json 的 cexWickGate / cexWickBitget / cexWickBinance'],
    when: facts => anyKey(facts, [['cexWick']], ['cexWickGate', 'cexWickBitget', 'cexWickBinance']),
    sources: [readme(CEX_WICK_IN), src('docs/archive/cex-wick.md', '若在 `config.json` 手工配置了 `cexWick` 托管块')],
  },
  {
    id: 'cex-wick-page', before: CEX_WICK_IN, verdict: 'manual', title: 'CEX 接针页面凭据与在途敞口',
    detail: '旧版本忽略 cex-wick-credentials.json 与 cex-wick.sqlite，页面不再管理 Gate / Bitget 接针与 Binance 对冲持仓',
    steps: ['当前版本已下线「CEX 接针」页；回退前请确认 Gate / Bitget / Binance 无剩余接针挂单与持仓（必要时先回退至 v0.325.0 核对）', '如需清理托管密钥，确认无残留敞口后再移除数据目录中的 cex-wick-credentials.json'],
    unknownHint: '在 Gate / Bitget / Binance 账户核对是否残留旧 CEX 接针挂单与持仓（必要时回退至 v0.325.0 核对）',
    when: filesState(['cex-wick-credentials.json', 'cex-wick-account.json'], 'CEX 接针挂单与持仓'),
    sources: [readme(CEX_WICK_IN), src('docs/archive/cex-wick.md', '执行「急停全撤」并结清 Gate / Bitget / Binance 全部实盘挂单与持仓')],
  },
  {
    id: 'exdiv-arb-page', before: EXDIV_ARB_IN, verdict: 'manual', title: '除息套利双腿任务、持仓与专户凭据',
    detail: 'v0.256.0 及更早版本不含除息套利模块，忽略 exdiv-arb.sqlite、exdiv-binance-account.json 与 exdiv-hl-account.json',
    steps: ['在 #/exdiv-arb 停用所有自动规则，核实并结清所有在途双腿任务与两所对应仓位，按需备份独立库与专户凭据文件'],
    unknownHint: '在 #/exdiv-arb 核对自动规则、在途双腿任务、活跃持仓与专户凭据',
    when: filesState(['exdiv-arb.sqlite', 'exdiv-binance-account.json', 'exdiv-hl-account.json'], '除息套利自动规则、在途双腿任务与持仓'),
    sources: [src('docs/exdiv-arb.md', '回滚前在 `#/exdiv-arb` 停用所有自动规则，核实并结清所有在途双腿任务与两所对应仓位')],
  },
  {
    id: 'retired-pairs-accounts', before: PAIRS_RETIRED_IN, verdict: 'blocking', title: '已下线配对引用的账户密钥',
    detail: '下线前的版本按 config.json 的 pairs 启动配对，密钥文件缺少其中任一账户时拒绝启动',
    steps: ['把 pairs 引用的账户（main / long / short）补回密钥文件的 accounts', '或从 config.json 删掉 pairs（同时没有任何模块时改为 "pairs": []）'],
    unknownHint: '对照 config.json 的 pairs 与密钥文件 accounts 里的账户名',
    when: retiredPairAccounts,
    sources: [readme(PAIRS_RETIRED_IN), src('docs/pair-removal.md', '如果只删了 `secrets.json` 的配对账户、`pairs` 还在，旧版本启动会报“缺少账户”')],
  },
  {
    id: 'retired-pairs-empty-config', before: PAIRS_RETIRED_IN, verdict: 'blocking', title: '没有模块时的 pairs',
    detail: '下线前的版本在 config.json 没有任何模块时要求写 pairs，下线后首次安装的空配置不带它',
    steps: ['在 config.json 加 "pairs": []'],
    when: facts => {
      if (!facts.config) return { holds: null, evidence: ['读不到 config.json'] };
      if (Object.hasOwn(facts.config, 'pairs')) return { holds: false, evidence: ['config.json 有 pairs'] };
      const modules = [...MODULE_KEYS, 'ondo', 'asterWick'].filter(key => Object.hasOwn(facts.config!, key));
      if (modules.length) return { holds: false, evidence: [`config.json 有模块 ${modules.join('、')}`] };
      return { holds: true, evidence: ['config.json 既没有 pairs 也没有任何模块'] };
    },
    sources: [readme(PAIRS_RETIRED_IN), src('docs/pair-removal.md', '回退到下线前的版本、又没有任何模块时，旧版本会要求 `pairs`')],
  },
  {
    id: 'mev-eth-v2', before: 'v0.209.0', verdict: 'blocking', title: '以太坊主网 MEV V2 与远端节点模式',
    detail: 'v0.208.0 及更早版本按 Base 主网读 MEV 配置且不认 mode: remote / controlToken，主网 mev.sqlite（chainId = 1）也不兼容旧版 Base 引擎',
    steps: [
      '在「MEV 套利」页停止实盘并等待在途交易结清',
      '在主平台执行 sudo bash install.sh --unset-mev（页面启用过的同步在设置页签移除 mev-wallet.json），远端节点机按需执行 sudo bash install-mev-worker.sh --uninstall',
    ],
    when: facts => {
      const cfg = anyKey(facts, [['mev']], ['mev']);
      const wallet = fileHas(facts, 'mev-wallet.json');
      if (cfg.holds === true) return cfg;
      if (wallet === true) return { holds: true, evidence: [...cfg.evidence, '数据目录有 mev-wallet.json'] };
      if (cfg.holds === null || wallet === null) {
        return { holds: null, evidence: [...cfg.evidence, ...(wallet === null ? ['读不到执行面数据目录'] : [])] };
      }
      return { holds: false, evidence: ['未配置 mev 且数据目录没有 mev-wallet.json，本条不涉及'] };
    },
    sources: [readme('v0.209.0'), src('docs/mev.md', '1.4 失败时会怎样与怎么回滚')],
  },
  {
    id: 'native-aster', before: 'v0.207.0', verdict: 'blocking', title: '原生跨所 Aster 场所',
    detail: 'v0.206.0 及更早版本的 parseBinding 不认 aster，库里留着该场所的账户或任务时旧版读到会报错',
    steps: ['停止所有含 Aster 的原生自动规则', '在任务进度与 Aster 上核实并结清在途单和两腿持仓', '在「原生跨所套利」页移除 Aster 账户'],
    unknownHint: '在「原生跨所套利」页查看 Aster 账户卡片、自动规则与在途任务',
    when: nativeVenueAccount('Aster', 'aster-account.json', facts => facts.asterRegistered),
    sources: [readme('v0.207.0'), src('docs/native-spread.md', '回退前停止含 Aster / Bitget 的自动规则')],
  },
  {
    id: 'native-bitget', before: 'v0.207.0', verdict: 'blocking', title: '原生跨所 Bitget 场所',
    detail: 'v0.206.0 及更早版本的 parseBinding 不认 bitget，库里留着该场所的账户或任务时旧版读到会报错',
    steps: ['停止所有含 Bitget 的原生自动规则', '在任务进度与 Bitget 上核实并结清在途单和两腿持仓', '在「原生跨所套利」页移除 Bitget 账户'],
    unknownHint: '在「原生跨所套利」页查看 Bitget 账户卡片、自动规则与在途任务',
    when: nativeVenueAccount('Bitget', 'bitget-account.json', facts => facts.bitgetRegistered),
    sources: [readme('v0.207.0'), src('docs/native-spread.md', '回退前停止含 Aster / Bitget 的自动规则')],
  },
  {
    id: 'apyx-phase02-bindings', before: 'v0.206.0', verdict: 'blocking', title: 'Apyx Phase 0–2 新枚举与 v2 金库绑定',
    detail: 'v0.205.0 不认新版循环贷枚举与新增配置键（routerPreference、marketKey、前兆告警键等）及 v2 11 字段金库绑定；在途 CoW 买单、预对冲单与循环贷交易须先核清',
    steps: [
      '在页面停止双引擎实盘，核清在途 CoW 买单、预对冲单、循环贷链上交易与 Binance STRCUSDT 对冲空单',
      '停止 trading-platform 服务，先运行 node scripts/apyx-rollback-config.ts --data-dir /var/lib/trading-platform --dry-run 只读预览，确认后去掉 --dry-run 执行离线清理',
      '若已绑定 v2 11 字段金库，备份归档 apyx-wallet.json 与 apyx-flash-loop-wallet.json 后再降级，按需恢复旧版 v1 绑定或以空钱包启动',
    ],
    unknownHint: '在 #/apyx/trade 与 #/apyx/flash-loop 查看在途单、循环贷配置与金库绑定',
    when: filesState([...APYX_EXEC_FILES, ...APYX_FLASH_FILES], 'Apyx 在途单、循环贷配置与金库绑定'),
    sources: [src('docs/apyx.md', '运行离线幂等回滚清理工具 `scripts/apyx-rollback-config.ts`')],
  },
  {
    id: 'apyx-flash-loop-wallet-v5', before: 'v0.202.0', verdict: 'blocking', title: 'Apyx 循环贷通用金库 5 元组钱包',
    detail: 'v0.202.0 的 apyx-flash-loop-wallet.json 是通用金库 5 元组格式，v0.201.1 不能按它管理循环贷；双引擎的运行意图键旧版忽略',
    steps: ['在 #/apyx/flash-loop 与 #/apyx/trade 停止双引擎实盘，结清 Morpho 仓位与 STRCUSDT 空单', '停服后私密归档 apyx-flash-loop-wallet.json（保留旧版备份或以空钱包启动旧版）'],
    when: facts => {
      const has = fileHas(facts, 'apyx-flash-loop-wallet.json');
      if (has === null) return { holds: null, evidence: ['读不到执行面数据目录'] };
      return has ? { holds: true, evidence: ['数据目录有 apyx-flash-loop-wallet.json'] } : { holds: false, evidence: ['数据目录没有 apyx-flash-loop-wallet.json，本条不涉及'] };
    },
    sources: [src('docs/apyx.md', '先停止双引擎实盘并归档新 5 元组 `apyx-flash-loop-wallet.json`'), src('docs/reviews/2026-12-07-apyx-auto-resume-and-flash-loop-privacy.md', '启动时 fail-closed 拒启')],
  },
  {
    id: 'native-hyperliquid', before: 'v0.205.0', verdict: 'blocking', title: '原生跨所 Hyperliquid 场所',
    detail: 'v0.204.0 及更早版本的 parseBinding 不认 hyperliquid，库里留着该场所的账户或任务时旧版读到会报错',
    steps: ['停止所有含 Hyperliquid 的自动规则', '在任务进度与 Hyperliquid 上核实并结清在途单和两腿持仓', '在「原生跨所套利」页移除 Hyperliquid 账户'],
    unknownHint: '在「原生跨所套利」页查看 Hyperliquid 账户卡片、自动规则与在途任务',
    when: facts => {
      const has = fileHas(facts, 'hyperliquid-account.json');
      if (facts.hyperliquidRegistered === true && !has) return { holds: true, evidence: ['执行器库里仍登记着 Hyperliquid 账户（数据目录没有或读不到 hyperliquid-account.json；通常是账户有未结束任务时文件被直接删除）'] };
      if (has === null) return { holds: null, evidence: ['读不到执行面数据目录，无法确认是否仍登记 Hyperliquid 账户'] };
      if (has) return { holds: true, evidence: ['数据目录有 hyperliquid-account.json（Hyperliquid 账户未移除）'] };
      // 文件可以在账户正忙时被直接删掉（吊销），那时执行器库里仍留着账户行与任务：按库里的账户行判定，读不到才交人工核对。
      if (facts.hyperliquidRegistered === false) return { holds: false, evidence: ['数据目录没有 hyperliquid-account.json，执行器库里也没有登记 Hyperliquid 账户'] };
      // 没有提供读库入口（undefined）时才按是否启用原生跨所推断；提供了却读失败（null）一律交人工核对。
      if (facts.hyperliquidRegistered === undefined && facts.nativeConfigured === false) return { holds: false, evidence: ['数据目录没有 hyperliquid-account.json，且未启用原生跨所套利'] };
      return { holds: null, evidence: [facts.nativeConfigured === true
        ? '数据目录没有 hyperliquid-account.json，但原生跨所已启用；读不到执行器库里是否还登记着 Hyperliquid 账户'
        : facts.nativeConfigured === false
          ? '数据目录没有 hyperliquid-account.json，原生跨所未启用；但读不到执行器库里是否还登记着 Hyperliquid 账户'
          : '数据目录没有 hyperliquid-account.json；无法确认是否启用原生跨所，也读不到执行器库里是否还登记着 Hyperliquid 账户'] };
    },
    sources: [readme('v0.205.0'), src('docs/native-spread.md', '回退前必须：停止所有含 Hyperliquid 的自动规则')],
  },
  {
    id: 'variational-auto-rules', before: 'v0.201.1', verdict: 'blocking', title: '含 Variational 的原生自动规则',
    detail: 'v0.201.0 会重新出现 Variational 成交价逃逸缺陷；回退前须停用含 Variational 的自动规则并核对在途委托',
    steps: ['在「原生跨所套利 → 自动开平仓」停用含 Variational 腿的规则', '按原任务核对在途 Variational 委托与两腿持仓'],
    unknownHint: '在「原生跨所套利」页查看自动规则的场所与在途任务',
    when: nativeState('含 Variational 的原生自动规则'),
    sources: [src('docs/reviews/2026-12-07-variational-cleared-price.md', '回退前须停用含 Variational 的自动规则并核对在途 Variational 委托')],
  },
  {
    id: 'options-taker-open', before: 'v0.201.0', verdict: 'manual', title: '期权对手价立即成交任务',
    detail: '旧版本忽略任务文档里的 execution 字段；进行中的任务须先结束',
    steps: ['在期权页确认没有进行中的任务'],
    unknownHint: '在期权页「组合执行」查看任务',
    when: moduleState('options', '进行中的期权任务'),
    sources: [src('docs/options.md', '回滚前确认没有进行中的任务；旧版本会忽略任务文档里多出的 `execution` 字段')],
  },
  {
    id: 'dex-recorder-retention', before: 'v0.200.0', verdict: 'manual', title: 'DEX 逐笔录制保留天数',
    detail: '旧版本忽略 retentionDays 按 7 天清理；之前设得更长的，旧版本第一次维护就会删掉 7 天之前的录制数据',
    steps: ['需要保留 7 天以前的录制数据时，回退前先备份 DEX 服务的录制库，或接受旧版删除'],
    unknownHint: '在「DEX 价差」录制设置查看保留天数',
    when: dexBusinessState('录制保留天数'),
    sources: [src('docs/dexspread.md', '旧版本第一次维护就会删掉 7 天之前的数据')],
  },
  {
    id: 'apyx-generic-vault-wallet', before: 'v0.199.0', verdict: 'blocking', title: 'Apyx 通用无特征金库钱包格式',
    detail: '新格式 apyx-wallet.json 含 expectedCodeHash 等字段，v0.198.1 的严格白名单会拒绝解析',
    steps: ['停止 Apyx 实盘并核清在途单与对冲仓位', '停服后私密归档新格式的 apyx-wallet.json，再切回旧版并恢复旧库文件或以空钱包启动'],
    unknownHint: '在 #/apyx/wallet 查看钱包模式与在途单',
    when: apyxExecState,
    sources: [src('docs/apyx.md', '停服务后归档新格式的 `apyx-wallet.json`')],
  },
  {
    id: 'apyx-flash-loop', before: 'v0.198.0', verdict: 'blocking', title: 'Apyx apyUSD 循环贷仓位',
    detail: 'v0.197.1 没有循环贷模块，回退后 Morpho 仓位与对应 STRCUSDT 空单无人管理',
    steps: ['在 #/apyx/flash-loop 停机并结清 Morpho apyUSD/USDC 仓位与对应 Binance STRCUSDT 空单'],
    unknownHint: '在 #/apyx/flash-loop 查看仓位与对冲',
    when: apyxFlashState,
    sources: [src('docs/apyx.md', '回滚前在 `#/apyx/flash-loop` 停机并结清 Morpho `apyUSD/USDC` 仓位与对应 Binance `STRCUSDT` 空单')],
  },
  {
    id: 'apyx-vault-strict-config', before: 'v0.197.1', verdict: 'blocking', title: 'Apyx 新版金库与暂存部署',
    detail: 'v0.197.0 读取金库配置用严格字段白名单且只能管理旧合约',
    steps: ['用当前版本暂停实盘，等已发部署取得最终结果，核清未结订单和对冲；已部署的新库先撤权、提资和解绑', '停止 trading-platform.service 后私密归档 apyx-wallet.json、apyx-vault-setup.json、apyx-vault-known.json 与 apyx-exec.sqlite（含 -wal、-shm）'],
    unknownHint: '在 #/apyx/wallet 与 #/apyx/trade 查看暂存部署、在途订单与对冲',
    when: apyxExecState,
    sources: [src('docs/apyx.md', '该版读取金库配置时使用严格的字段白名单，并且仅能管理旧合约')],
  },
  {
    id: 'apyx-buy-rollover', before: 'v0.197.0', verdict: 'blocking', title: 'Apyx 买单临期接力提前量',
    detail: 'v0.196.3 的 refreshLeadSec 下限是 20 秒；接力中的买单由旧版按旧逻辑处理',
    steps: ['若在页面把 refreshLeadSec 调到 10–19 秒，先改回 20–120 秒并保存', '停止会话，等在途买单结清后再降级'],
    unknownHint: '在 #/apyx/trade 查看 refreshLeadSec 与在途买单',
    when: apyxExecState,
    sources: [src('docs/reviews/2026-12-07-apyx-buy-rollover.md', '降级前须先改回 `20–120s` 并保存'), src('docs/apyx.md', '回滚前须先在页面将其改回 `20–120s` 并保存')],
  },
  {
    id: 'apyx-audit-recovery', before: 'v0.196.2', verdict: 'blocking', title: 'Apyx 成交终态证明与对冲恢复',
    detail: '旧版不能解释新增的终态证明、孤儿单队列与账户归属，可能按原规则重新处理同一批历史回报',
    steps: ['停用 Apyx 实盘，按订单 UID 与 Binance 客户端单号核清在途与人工待核订单，结清 apxUSD 与 STRC 敞口', '停服备份 apyx-exec.sqlite（含 WAL）与钱包配置，停服期间把 apyx-wallet.json 安全移出数据目录，回退后保持实盘关闭', '仍有未知单时保持停服并保留较新账本'],
    unknownHint: '在 #/apyx/trade 与持仓页查看在途、待核订单与对冲',
    when: apyxExecState,
    sources: [src('docs/apyx.md', '停服期间将 `apyx-wallet.json` 安全移出数据目录'), src('docs/apyx.md', '按订单 UID 和 Binance 客户端单号核清两腿并结清敞口'), src('docs/reviews/2026-12-06-apyx-vault-audit-integration.md', '回滚前先暂停执行并核对暂存部署、链上授权、CoW 订单和 Binance 在途对冲'), src('docs/reviews/2026-12-06-apyx-transaction-finality.md', '发生故障时先停用新提交，保存并核对在途记录')],
  },
  {
    id: 'aster-wick-ledger', before: 'v0.196.2', verdict: 'blocking', title: 'Aster 接针原单状态与成交核验',
    detail: '旧版不能安全接管本批尚未核实的委托，可能按旧口径重发替代平仓单',
    steps: ['停用接针，在原账户核实并结清双所挂单、持仓与在途成交', '备份 aster-wick.sqlite 后再切换版本'],
    unknownHint: '在「Aster 接针」页与两家交易所核对挂单、持仓和在途回执',
    when: asterWickState,
    sources: [src('docs/archive/aster-wick.md', '回退前停用接针，在原账户核实双所挂单、持仓与在途成交'), src('docs/archive/aster-wick.md', '前停用接针，核对并结清双所挂单、仓位和在途回执'), src('docs/reviews/2026-12-06-aster-ledger-audit.md', '前应停止两模块')],
  },
  {
    id: 'aster-unwind-evidence', before: 'v0.196.2', verdict: 'blocking', title: 'ASTER 拆单成交证据',
    detail: '旧程序可能按旧口径展示缺少价格证据的收益，不能接续本批未核实的原单',
    steps: ['v0.244.0 起拆单已下线、不会再有活动任务；仍要核对时先回到 v0.243.1，在「双边拆单」页停止活动任务并核对原单', '备份 aster-unwind.sqlite'],
    unknownHint: '当前版本已没有「双边拆单」页：下线前已确认无活动任务与 unw-* 挂单；仍需核对时先回到 v0.243.1 在该页查看，并在 Aster 网页核对 unw-* 挂单',
    when: filesState(['aster-unwind.sqlite'], '活动拆单任务'),
    sources: [src('docs/archive/aster-unwind.md', '前停止活动任务、核对原单并备份 `aster-unwind.sqlite`')],
  },
  {
    id: 'mev-chain-audit', before: 'v0.196.2', verdict: 'blocking', title: 'MEV 停止回执与在途交易核对',
    detail: '旧引擎会再次按连续空回执判丢失；旧会话报价与停止回执须先在当前版本核清',
    steps: ['停止 MEV 实盘，等写锁释放，用当前版本按原哈希和 nonce 核对在途交易与停止回执', '保留 mev.sqlite 与 mev-stop-retries.sqlite', '回退后从观察模式启动，人工重新确认后再开实盘'],
    unknownHint: '在「MEV 套利」页查看实盘状态与在途交易',
    when: mevBusinessState,
    sources: [src('docs/reviews/2026-12-06-chain-audit.md', '前先停止实盘，保留 `mev.sqlite` 和 `mev-stop-retries.sqlite`'), src('docs/reviews/2026-12-06-chain-audit.md', '先停实盘，用原哈希和 nonce 核对仍在途的交易'), src('docs/mev.md', '前停实盘，等写锁释放，按原号核对停止回执'), src('docs/mev.md', '前先停实盘，回退后仍需人工重新确认启动')],
  },
  {
    id: 'options-m50-evidence', before: 'v0.196.2', verdict: 'blocking', title: '期权与 M50 永续对冲的逐笔证据',
    detail: '旧版本不能按新增的逐笔证据约束结算，可能低报须手动处理的永续持仓',
    steps: ['暂停新操作并停止跟价，按关联号和交易所订单号逐笔核对所有未决期权与永续订单、确认仓位', '保留 options.sqlite 的订单号、冲突标记与已记账数量', '关闭定时分析并等待在途分析结束'],
    unknownHint: '在期权页任务列表与 Bybit 账户核对未决委托和仓位',
    when: moduleState('options', '未决期权与永续任务'),
    sources: [src('docs/reviews/2026-12-06-options-assets-audit.md', '回滚前必须核实未决永续单'), src('docs/reviews/2026-12-06-m50-hedge-evidence.md', '回滚前暂停新操作，按关联号和交易所订单号逐笔核对所有未决永续'), src('docs/options.md', '前先逐笔核对未决期权与永续订单'), src('docs/options.md', '回退前先关闭定时分析并等待在途分析结束')],
  },
  {
    id: 'read-token-redaction', before: 'v0.196.2', verdict: 'manual', title: '只读令牌的私有引用打码',
    detail: '旧版本会再次向 portfolio 令牌返回订单与成交原始编号；已发出的应答不能撤回',
    steps: ['回退前吊销能读账户资料的 portfolio 令牌'],
    when: readTokenFile,
    sources: [src('docs/mcp.md', '回退前应吊销能读相关账户资料的令牌'), src('docs/reviews/2026-11-19-mcp-readonly.md', '前应吊销相关 `portfolio` 令牌')],
  },
  {
    id: 'oil-submitted-requests', before: 'v0.196.2', verdict: 'manual', title: '已提交的调平与交易请求',
    detail: '前端回退无需迁移账本，但已发出的编号须在回退或刷新前核对',
    steps: ['在「待核对交易请求」和任务列表按原编号核清已发送的调平请求与其他已提交操作'],
    unknownHint: '在海力士页与待核对交易请求列表查看',
    when: moduleState('oil', '已提交的调平与交易请求'),
    sources: [src('docs/reviews/2026-12-06-frontend-issue-audit.md', '先核清已发送的调平请求'), src('docs/reviews/2026-12-06-frontend-issue-audit.md', '对已经提交的操作先在待核对交易请求和任务列表核对原编号')],
  },
  {
    id: 'fundingbook-backup', before: 'v0.196.2', verdict: 'manual', title: '资金费模拟盘采集进度',
    detail: '旧版按旧口径重建采集进度；回退前须保留完整库以便再次升级时重建身份',
    steps: ['停止资金费采集', '备份完整的 fundingbook.sqlite（含模拟账本、参数与规划历史）后再回退'],
    sources: [src('docs/fundingbook.md', '停采并备份完整 SQLite 库后切回旧版'), src('docs/reviews/2026-12-06-markets-audit.md', '先停采并保留完整的 `fundingbook.sqlite` 备份')],
  },
  {
    id: 'dex-scalp-paused', before: 'v0.196.2', verdict: 'manual', title: '剥头皮持续拒单暂停',
    detail: '旧版读取已有暂停标记和未决编号，恢复后重新使用旧版拒单策略',
    steps: ['回退前核对仍在途的剥头皮订单与已暂停的配对', '回退后恢复运行前核对拒单原因及持仓'],
    unknownHint: '在「DEX 价差 → 剥头皮」页查看暂停配对与在途订单',
    when: dexBusinessState('剥头皮暂停配对与在途订单'),
    sources: [src('docs/dexspread.md', '回退前须核对仍在途的订单与已暂停的配对'), src('docs/reviews/2026-12-06-varlighter-scalp-audit.md', '恢复运行前应核对拒单原因及持仓')],
  },
  {
    id: 'dex-mixed-load-checkpoint', before: 'v0.196.2', verdict: 'manual', title: 'DEX 混合负载检查点与缓存',
    detail: '旧版恢复同步检查点、价格投影与自适应读取；需要重启 DEX 重建缓存，原数据库、WAL 与未决订单必须保留',
    steps: ['回退时恢复同步检查点、价格投影与自适应读取，并重启 DEX 重建缓存', '保留原 SQLite 数据库、WAL 和未决订单，不用空库替代'],
    unknownHint: '核对 DEX 数据目录里的 SQLite、WAL 与未决订单',
    when: dexBusinessState('数据库、WAL 与未决订单'),
    sources: [src('docs/reviews/2026-12-06-dex-mixed-load.md', '单独回退时先恢复同步检查点'), src('docs/reviews/2026-12-06-dex-mixed-load.md', '保留原数据库、WAL 和未决订单'), src('docs/dexspread.md', '回滚时恢复原同步检查点并重启 DEX')],
  },
  {
    id: 'installer-pending-revocation', before: 'v0.196.2', verdict: 'manual', title: '安装器未完成的密码吊销与巡检恢复',
    detail: '未完成的密码吊销与未确认的巡检恢复只能由修复后的安装器收尾',
    steps: ['若改过页面密码且吊销未完成，先用当前安装器收尾', '巡检回退未确认恢复时保留私有备份'],
    sources: [src('docs/reviews/2026-12-06-platform-service-audit.md', '未完成的密码吊销须先用修复版安装器收尾')],
  },
  {
    id: 'apyx-cow-vault-v2', before: 'v0.194.0', verdict: 'blocking', title: 'Apyx 执行库 v2 与 ERC-1271 代理金库',
    detail: 'v0.185.0–v0.193.0 的 ApyxExecStore 只认 v1，会拒绝打开已升到 v2 的 apyx-exec.sqlite；早于 v0.185.0 的版本不打开它（见 v0.185.0 一条）',
    steps: ['用 invalidateCowOrders / bumpOrderEpoch / emergencyPause 停机作废，等在途 CoW 挂单结清，平清 apxUSD 与 STRCUSDT 持仓，revokeRelayerApprovals 收回授权', '停机后备份归档并移出 apyx-exec.sqlite* 与 apyx-wallet.json，旧版启动后按需重新绑定 EOA 热钱包'],
    unknownHint: '在 #/apyx/trade 与 #/apyx/wallet 查看在途挂单、持仓与授权',
    when: (facts, { target }) => {
      if (compareTags(target, 'v0.185.0') < 0) return { holds: false, evidence: ['目标版本早于 v0.185.0，不打开 apyx-exec.sqlite，见 v0.185.0 一条'] };
      const db = fileHas(facts, 'apyx-exec.sqlite');
      if (db === true) return { holds: true, evidence: ['数据目录有 apyx-exec.sqlite（当前版本已升到 v2）'] };
      return apyxExecState(facts);
    },
    sources: [src('docs/reviews/2026-12-06-apyx-cow-vault.md', '回退前须先停机并结清在途 CoW 挂单'), src('docs/apyx.md', '旧版 `v1` `ApyxExecStore` 会拒绝打开已升至 `v2` 的 `apyx-exec.sqlite`'), src('docs/frontend.md', '回退前先停机并由冷钱包/Operator 结清在途 CoW 挂单与 Binance 仓位')],
  },
  {
    id: 'options-ai-custom', before: 'v0.191.0', verdict: 'manual', title: '期权 AI 提案与跨到期日组合',
    detail: '旧版本不读 options-ai.sqlite；已开出的 ai_custom 持仓旧版仍可手动平仓，但跨期 MTM 采样不完整',
    steps: ['在「组合执行」确认没有进行中或需人工核对的任务', '跨期持仓建议平仓或等到期后再回退'],
    unknownHint: '在期权页「组合执行」查看任务与跨期持仓',
    when: moduleState('options', 'AI 组合任务与跨期持仓'),
    sources: [src('docs/options.md', '先在「组合执行」确认没有进行中或需人工核对的任务')],
  },
  {
    id: 'apyx-exec-v1', before: 'v0.185.0', verdict: 'blocking', title: 'Apyx CoW 实盘执行',
    detail: 'v0.184.1 没有 Apyx 实盘执行，忽略 apyx-exec.sqlite 与 apyx-wallet.json；回退后在途 CoW 挂单与 STRCUSDT 对冲无人管理',
    steps: ['在 #/apyx/trade 点击「急停全撤」，等在途 CoW 挂单过期结清', '平清 apxUSD 与 STRCUSDT 持仓'],
    unknownHint: '在 #/apyx/trade 查看在途挂单与持仓',
    when: apyxExecState,
    sources: [src('docs/apyx.md', '回滚前在 `#/apyx/trade` 点击「急停全撤」并等待在途 CoW 挂单过期结清'), src('docs/reviews/2026-12-06-apyx-exec.md', '回滚前须在 `#/apyx/trade` 点击「一键急停全撤」')],
  },
  {
    id: 'aster-wick-page', before: 'v0.186.0', verdict: 'manual', title: 'Aster 接针页面启用',
    detail: 'v0.185.1 及更早版本不读数据目录里的 aster-wick-credentials.json 与 aster-wick-account.json，回退后入口隐藏、引擎不再运行',
    steps: ['在「Aster 接针」页停止策略并结清实盘持仓', '不想让专用私钥留在服务器上，在「参数与风控 → 账户与凭据管理」移除账户凭据'],
    when: facts => {
      const files = ['aster-wick-credentials.json', 'aster-wick-account.json'].map(name => [name, fileHas(facts, name)] as const);
      const present = files.filter(([, has]) => has === true).map(([name]) => `数据目录有 ${name}`);
      if (present.length) return { holds: true, evidence: present };
      if (files.some(([, has]) => has === null)) return { holds: null, evidence: ['读不到执行面数据目录'] };
      return { holds: false, evidence: ['数据目录没有 Aster 接针的页面凭据文件'] };
    },
    sources: [readme('v0.186.0'), src('docs/archive/aster-wick.md', '9. 页面直接录入与动态激活（v0.186.0，R3）')],
  },
  {
    id: 'aster-wick-config', before: 'v0.180.0', verdict: 'blocking', title: 'Aster 接针配置块',
    detail: '旧版本不认识 config.json asterWick / 密钥文件 asterWickBinance，配置检查失败',
    steps: ['在「Aster 接针」页急停全撤并结清全部实盘持仓', '删去 config.json 的 asterWick 与密钥文件的 asterWickBinance'],
    when: facts => anyKey(facts, [['asterWick']], ['asterWickBinance']),
    sources: [readme('v0.180.0'), src('docs/archive/aster-wick.md', '`v0.179.0` 严格校验未知顶层键')],
  },
  {
    id: 'trail-exit', before: 'v0.174.0', verdict: 'blocking', title: '剥头皮 trail 退出模式',
    detail: 'v0.173.0 拒绝含 trail 的剥头皮配对配置并关停总开关，未识别的 exit 当作 flip 执行',
    steps: ['平掉全部 trail 持仓', '把配置为 trail 的剥头皮配对切回 reverse / flip / mirror / hold'],
    unknownHint: '在「DEX 价差 → 剥头皮」页逐个查看配对的退出方式与在途持仓',
    when: facts => {
      const enabled = dexEnabled(facts);
      if (enabled === false) return { holds: false, evidence: [dexOffReason(facts)] };
      if (!facts.scalp) return { holds: null, evidence: ['读不到 DEX 价差服务的剥头皮视图，或视图结构与预期不符'] };
      const { trailPairs, trailPositions } = facts.scalp;
      const evidence = [`trail 配对 ${trailPairs} 个`, `trail 在途持仓 ${trailPositions} 笔`];
      return { holds: trailPairs > 0 || trailPositions > 0, evidence };
    },
    sources: [src('docs/dexspread.md', '58.3 前端、影响面与回滚'), src('docs/reviews/2026-12-04-dexspread-trail-and-tick-qty.md', '回滚前须先平掉全部 `trail` 实盘持仓')],
  },
  {
    id: 'native-session-recheck', before: 'v0.172.1', verdict: 'manual', title: 'Variational 发送前会话复核',
    detail: '回退可复用当前配置及账本，已发或发送结果不明的委托仍须按原任务核对',
    steps: ['按原任务核对已发或发送结果不明的 Variational 委托'],
    unknownHint: '在「原生跨所套利」任务进度查看结果不明的委托',
    when: nativeState('结果不明的 Variational 委托'),
    sources: [src('docs/native-spread.md', '已发或发送结果不明的委托仍须按原任务核对')],
  },
  {
    id: 'trade-request-receipts', before: 'v0.168.0', verdict: 'manual', title: '领域回执与 DEX 受理库的原请求号',
    detail: '旧版本没有版本化的原编号查询；回退期间已发起的交易只能按原编号和业务记录人工核对',
    steps: ['先停止新的交易受理', '按原编号、交易所订单和持仓核对未决请求与 DEX 未决命令、在途订单和待核对测速探针', '确认期权定时停发已保存到原主状态，并让当前版本完成会话标记清理', '保留现有账本、请求编号、DEX SQLite 与未决任务，回退后使用对应版本的页面按原编号核对并恢复'],
    sources: [src('docs/reviews/2026-12-04-architecture-trade-requests.md', '回退固定 `v0.166.2`，先停新受理'), src('docs/trade-requests.md', '老版服务返回 404、代理掉答或无法解析 v1 响应时，原编号仍为未决'), src('docs/dexspread.md', '回滚前按原编号、订单和持仓核对未决请求'), src('docs/reviews/2026-12-04-arch-gaps-dex-commands.md', '回滚前按原号核对未决命令'), src('docs/reviews/2026-12-04-arch-gaps-domains.md', '确认期权定时停发已保存到原主状态'), src('docs/reviews/2026-12-04-arch-gaps-domains.md', '先让当前版本完成该标记的清理'), src('docs/options.md', '回滚到 v0.166.2 前先核对关闭值已落在原主状态'), src('docs/reviews/2026-12-04-arch-gaps-upstream-sync.md', '回退前以原编号、交易所订单和持仓核对未决请求')],
  },
  {
    id: 'var-cooldown-handoff', before: 'v0.168.0', verdict: 'manual', title: 'Var 限流期限的持久交接与两步回退',
    detail: '旧 executor 只认执行目录的 var-screener-retry-at；交接逻辑只在当前安装器里',
    steps: ['用当前或更新的安装器执行 sudo bash install.sh --version <目标版本>，不要直接运行旧版本自带的 install.sh', '先回退 market、再回退 executor 时，第二步同样用当前安装器，让它合并执行目录里的交接期限'],
    sources: [src('docs/var-screener.md', '组件可回退到 `v0.166.2`'), src('docs/reviews/2026-12-04-architecture-public-observers.md', '直接运行 `v0.166.2` 自带的安装器没有交接逻辑'), src('docs/update.md', 'EQN 与 Var 采集迁移后的回退同样用当前或更新的安装器')],
  },
  {
    id: 'native-sustained-rules', before: 'v0.166.0', verdict: 'blocking', title: '原生跨所套利的持续开仓规则',
    detail: 'v0.165.0 及更早版本不能终结新版持续 30 秒开仓规则，可能一直占用持仓归属',
    steps: ['在「原生跨所套利 → 自动开平仓」结束全部使用持续开仓的在途规则', '核对交易所两腿数量与本地持仓一致后再回退'],
    unknownHint: '在「原生跨所套利」页检查自动规则的「持续 30 秒开仓」策略及在途状态',
    when: nativeState('使用持续策略的原生规则'),
    sources: [src('docs/reviews/2026-12-03-architecture-strategy.md', '常规回退前在新版停止持续规则'), src('docs/native-spread.md', '常规回退前先停止持续规则，等待在途任务结清')],
  },
  {
    id: 'scalp-subaccount-master', before: 'v0.165.0', verdict: 'blocking', title: '剥头皮凭据的子账户 master 字段',
    detail: '旧版解析 live-keys.json 遇到不认识的 master 字段会判整份文件无效，所有场所的下单凭据都不可用',
    steps: ['关闭剥头皮并平掉或结清全部剥头皮持仓', '在「实盘准备 → 下单凭据」移除整项 Entropy 剥头皮凭据（带所属主账户的那一项）；不要只删 master 字段沿用子账户地址'],
    unknownHint: '在服务器上用 root 查看 DEX 价差服务数据目录里 live-keys.json 的 entropy_scalp 项是否有 master 字段（只看字段名，不要复制或外发文件）',
    when: facts => {
      const enabled = dexEnabled(facts);
      // A disabled DEX still keeps live-keys.json: an old version that re-enables it rejects the whole file.
      if (enabled === false && facts.liveKeys === null) return { holds: null, evidence: [`${dexOffReason(facts)}，但 DEX 价差服务的 live-keys.json 仍可能带 master，旧版重新启用 DEX 时整份凭据失效`] };
      if (facts.liveKeys === null) return { holds: null, evidence: ['本进程读不到 DEX 价差服务的 live-keys.json'] };
      if (facts.liveKeys === 'absent') return { holds: false, evidence: ['没有 live-keys.json'] };
      if (!facts.liveKeys.scalp) return { holds: false, evidence: ['live-keys.json 没有 entropy_scalp 项'] };
      return facts.liveKeys.scalpMaster
        ? { holds: true, evidence: ['live-keys.json 的 entropy_scalp 项含 master 字段'] }
        : { holds: false, evidence: ['live-keys.json 的 entropy_scalp 项没有 master 字段'] };
    },
    sources: [src('docs/dexspread.md', '51.3 影响面、失败时的表现与回滚'), src('docs/reviews/2026-12-03-dexspread-scalp-subaccount.md', '回滚到 `v0.164.0` 前须先移除带 `master` 的剥头皮凭据')],
  },
  {
    id: 'dex-scalp-account', before: 'v0.162.0', verdict: 'blocking', title: '独立剥头皮账户 entropy_scalp',
    detail: '旧版本忽略 entropy_scalp 配置段，活跃的剥头皮持仓回退后无人管理',
    steps: ['关闭剥头皮开关并平清或结清全部活跃剥头皮持仓（v0.237.0 起页面已去掉剥头皮页签：先回滚到 v0.236.1 在 #/varlighter/scalp 操作，再继续回滚）'],
    unknownHint: '用只读 MCP 的 varlighter（view=scalp）查看总开关与持仓，或回滚到 v0.236.1 在「DEX 价差 → 单边剥头皮」页查看',
    when: dexBusinessState('剥头皮持仓'),
    sources: [src('docs/dexspread.md', '回滚至 `v0.161.4` 前须先关闭剥头皮开关并平清/结清全部活跃剥头皮持仓')],
  },
  {
    id: 'dex-scalp-live', before: 'v0.157.0', verdict: 'blocking', title: 'Entropy 单边剥头皮实盘',
    detail: 'v0.156.0 没有剥头皮实盘，在途或卡住的单腿持仓回退后无人管理',
    steps: ['在 #/varlighter/scalp 关闭剥头皮实盘总开关（v0.237.0 起页面已去掉该页签：先回滚到 v0.236.1 再操作）', '把所有在途或卡住的单腿持仓平仓或人工结清'],
    unknownHint: '用只读 MCP 的 varlighter（view=scalp）查看持仓，或回滚到 v0.236.1 在「DEX 价差 → 单边剥头皮」页查看',
    when: dexBusinessState('剥头皮单腿持仓'),
    sources: [src('docs/dexspread.md', '前必须先在 `#/varlighter/scalp` 关闭剥头皮实盘总开关'), src('docs/reviews/2026-12-03-dexspread-scalp-live.md', '**回滚前必须先关闭剥头皮开关并平清/结清全部活跃单腿持仓**')],
  },
  {
    id: 'disabled-modules', before: 'v0.155.0', verdict: 'blocking', title: '模块开关 disabledModules',
    detail: '旧版本不认识 disabledModules，配置检查失败',
    steps: ['在「设置 → 模块开关」把已关闭的模块全部开启（或手工删掉 config.json 的 disabledModules）'],
    when: facts => anyKey(facts, [['disabledModules']]),
    sources: [readme('v0.155.0'), src('docs/module-switch.md', '**回退前先在设置页把关闭的模块全部开启**')],
  },
  {
    id: 'native-equity', before: 'v0.153.0', verdict: 'blocking', title: '原生跨所股票/ETF 永续',
    detail: 'v0.152.1 及更早版本拒绝股票/ETF 永续下单并屏蔽「带入平仓」，遗留锁定资源会让旧版拒绝平仓',
    steps: ['停止所有股票/ETF 与 variational 自动规则', '在任务进度与各交易所核实并结清在途股票/ETF 单与跨所股票持仓'],
    unknownHint: '在「原生跨所套利」页查看自动规则与股票/ETF 持仓',
    when: nativeState('股票/ETF 原生规则与持仓'),
    sources: [src('docs/native-spread.md', '回退前必须先停止所有股票/ETF 与 `variational` 自动规则'), src('docs/reviews/2026-12-02-native-spread-equities.md', '回退前须停止所有未结束的股票/ETF 自动规则')],
  },
  {
    id: 'native-var-funding-interval', before: 'v0.151.2', verdict: 'blocking', title: 'Variational 4h/8h 资金费周期规则',
    detail: 'v0.151.1 只认 1 小时周期的 Variational 合约，涉及 4h/8h 周期的规则回退后无法正常管理',
    steps: ['停止涉及 4h/8h 周期 Variational 规则的自动任务', '核实并结清在途单与双腿持仓'],
    unknownHint: '在「原生跨所套利」页查看 Variational 规则',
    when: nativeState('Variational 4h/8h 周期规则'),
    sources: [src('docs/reviews/2026-12-02-native-spread-var-funding-interval.md', '前须先停止涉及 4h/8h 周期 Variational 规则的自动任务')],
  },
  {
    id: 'native-variational', before: 'v0.151.0', verdict: 'blocking', title: '原生跨所 Variational 场所与动态合约',
    detail: 'v0.150.0 的 parseNativeTicket 与执行器只接受 Binance、Bybit、OKX；v0.149.1 只接受原 12 币种',
    steps: ['停止所有自动规则（尤其是含 variational 的规则与 12 币种之外的动态合约规则）', '在任务进度与各交易所核实并结清在途单、两腿持仓及未决敞口'],
    unknownHint: '在「原生跨所套利」页查看自动规则与持仓',
    when: nativeState('含 Variational 或动态合约的原生规则'),
    sources: [src('docs/native-spread.md', '（尤其是含 `variational` 的规则与 12 币种之外的动态合约规则）'), src('docs/reviews/2026-12-02-native-spread-scanner-parity.md', '回退前须停止所有自动规则尤其是新增动态合约规则')],
  },
  {
    id: 'var-screener-flag', before: 'v0.149.0', verdict: 'blocking', title: 'Var 标的筛选开关 varScreener',
    detail: 'v0.148.0 的顶层键检查不认识 varScreener（包括 "varScreener": false），配置检查失败',
    steps: ['从 config.json 删掉 varScreener'],
    when: facts => anyKey(facts, [['varScreener']]),
    sources: [src('docs/var-screener.md', '`"varScreener"` 字段，须先删除该键')],
  },
  {
    id: 'dex-xyz', before: 'v0.141.0', verdict: 'blocking', title: 'DEX xyz 场所与自适应套利',
    detail: '旧版 bindingProblem 会把含 xyz 的持仓置为 stuck，旧 settle 可能误结清',
    steps: ['平清全部 xyz 实盘持仓', '结清所有 opening / closing / stuck 切片'],
    unknownHint: '在「DEX 价差 → 实盘准备」查看 xyz 持仓与切片',
    when: dexBusinessState('xyz 持仓与未决切片'),
    sources: [src('docs/dexspread.md', '回滚前必须先平清全部 `xyz` 实盘持仓并结清所有未决切片')],
  },
  {
    id: 'dex-order-ledger', before: 'v0.135.0', verdict: 'blocking', title: 'DEX 实盘与测速的逐笔未决订单账本',
    detail: '旧版本没有逐笔订单意图、账户归属和已核对自编号高水位，可能漏掉结果未知或意外成交的委托',
    steps: ['关闭 DEX 实盘和下单测速', '逐笔核对并处理所有未决订单与持仓，在页面结清待核对测速单', '确认两腿交易所数量与本地记录一致后再回退'],
    unknownHint: '在「DEX 价差 → 实盘准备 / 下单测速」查看未决订单、待核对测速单与持仓',
    when: dexBusinessState('未决订单与自编号高水位'),
    sources: [src('docs/dexspread.md', '退回 v0.134.0 前先关闭实盘和测速')],
  },
  {
    id: 'options-schedule-stop', before: 'v0.134.1', verdict: 'manual', title: '期权定时开仓与询价',
    detail: '回退前须关闭定时开仓，等执行中的任务与询价核清',
    steps: ['关闭定时开仓', '等待执行中的期权任务与询价核清'],
    unknownHint: '在期权页查看定时开仓开关、任务与询价',
    when: moduleState('options', '执行中的期权任务与询价'),
    sources: [src('docs/options.md', '回退到 v0.134.0 前先关闭定时开仓，等待执行中的任务与询价核清')],
  },
  {
    id: 'dex-live-exec-stop', before: 'v0.133.0', verdict: 'compatible', title: 'DEX 止损持续确认参数',
    detail: '不用迁移配置；旧版本不读 liveExecStop，止损恢复为一笔触线立即平仓',
    steps: [],
    sources: [src('docs/dexspread.md', '31.4 影响面与回滚')],
  },
  {
    id: 'aster-unwind-hidden', before: 'v0.132.0', verdict: 'blocking', title: 'ASTER 拆单 HIDDEN 隐藏单',
    detail: '旧版本不认识 HIDDEN 任务载荷；活动拆单和 unw-* 挂单不会按新版逻辑继续管理',
    steps: ['v0.244.0 起拆单已下线、不会再有活动任务；仍要核对时先回到 v0.243.1，在「双边拆单」页结束运行中的任务，尤其是 HIDDEN 任务', '在交易所确认已无任何 unw-* 挂单'],
    unknownHint: '当前版本已没有「双边拆单」页：下线前已确认无活动任务与 unw-* 挂单；仍需核对时先回到 v0.243.1 在该页查看，并在 Aster 网页核对 unw-* 挂单',
    when: filesState(['aster-unwind.sqlite'], '活动拆单任务'),
    sources: [src('docs/archive/aster-unwind.md', '1. 范围与回滚')],
  },
  {
    id: 'dex-mev-persistence', before: 'v0.127.1', verdict: 'manual', title: 'DEX 终态写入与待保存结算',
    detail: '旧版本沿用原表和设置键，但「等待保存结算」的记录须先在新版完成；MEV 回退后恢复旧目录筛选',
    steps: ['关闭 DEX 新开仓', '等所有「等待保存结算」的记录完成，并核对人工处理项'],
    unknownHint: '在「DEX 价差 → 实盘准备」查看待保存结算与人工处理项',
    when: dexBusinessState('待保存结算与人工处理项'),
    sources: [src('docs/reviews/2026-11-30-dex-mev-issues.md', 'DEX 回退前关闭新开仓，等待收尾的记录完成'), src('docs/dexspread.md', '回退到 v0.127.0 前关闭新开仓')],
  },
  {
    id: 'dex-order-bench', before: 'v0.122.0', verdict: 'manual', title: 'DEX 下单测速任务',
    detail: '旧版本忽略 orderBenchRuntime 与 orderBenchHistory，不会继续或停止新版测速任务',
    steps: ['等待或手动停止正在进行的测速', '若有意外成交或结果未知的探针，先在原账户核对订单与持仓并处理'],
    unknownHint: '在「DEX 价差 → 下单测速」检查运行中与待核对的任务',
    when: dexBusinessState('测速任务与待核对记录'),
    sources: [src('docs/dexspread.md', '26.3 失败路径、安全护栏与回滚'), src('docs/dexspread.md', '回滚前先等待或手动停止正在进行的测速任务')],
  },
  {
    id: 'dex-first-leg', before: 'v0.118.0', verdict: 'blocking', title: 'DEX 先发 B 腿的开仓中持仓',
    detail: '旧版本不认 first 与 hedge 字段，可能把第一腿已成交的 B 腿当作未成交，或漏掉应回补的数量',
    steps: ['关闭 DEX 实盘总开关', '等实盘页没有「开仓中」持仓，并人工核对所有先发 B 腿记录的两腿数量'],
    unknownHint: '在「DEX 价差 → 实盘准备」查看先发腿设置与「开仓中」持仓',
    when: dexBusinessState('先发腿记录与开仓中持仓'),
    sources: [src('docs/dexspread.md', '23.3 影响面、失败与回滚')],
  },
  {
    id: 'mev-factory-fee', before: 'v0.116.0', verdict: 'blocking', title: 'MEV factoryFee 合约与 24 个以上的代币白名单',
    detail: '旧版核不通过新版部署的合约；旧版白名单最多 24 个，超出会按地址截断，可能截掉 USDC',
    steps: ['在「MEV 套利」页停止实盘', '若已按新版部署合约，按文档重新部署或保留与旧版匹配的合约', '把代币白名单减到 24 个以内并确认 USDC 保留'],
    unknownHint: '在「MEV 套利」页核对合约部署版本和代币白名单数量',
    when: mevBusinessState,
    sources: [src('docs/mev.md', '1.10 更多池子与代币（v0.116.0，R3）'), src('docs/mev.md', '回滚前先在页面把白名单减到 24 个以内')],
  },
  {
    id: 'dex-live-paper-id', before: 'v0.112.0', verdict: 'blocking', title: 'DEX 独立实盘持仓的 paperId',
    detail: '旧版本会把找不到模拟持仓对应关系的新版实盘仓按 paper_gone 立即平掉',
    steps: ['在页面关闭 DEX 实盘', '平掉全部实盘持仓并确认两腿交易所数量一致后再回退'],
    unknownHint: '在「DEX 价差 → 实盘准备」核对全部实盘持仓；预览不读取私有持仓库',
    when: dexBusinessState('实盘持仓与 paperId'),
    sources: [src('docs/dexspread.md', '**回滚到 v0.111.2 之前先在页面关闭实盘并平掉实盘持仓**')],
  },
  {
    id: 'dex-live', before: 'v0.102.0', verdict: 'blocking', title: 'DEX 价差实盘',
    detail: '旧版本不认识 live_positions 与 live-keys.json，回退后已有的实盘持仓无人管理',
    steps: ['在页面关闭实盘并把实盘持仓平掉', '不想让凭据留在服务器上，回退前在页面移除'],
    unknownHint: '在「DEX 价差 → 实盘准备」查看实盘持仓',
    when: dexBusinessState('实盘持仓'),
    sources: [src('docs/dexspread.md', '**回滚到 v0.101.0 之前，先在页面关闭实盘并把实盘持仓平掉**'), src('docs/reviews/2026-11-27-dexspread-live-direct.md', '回滚前先在页面关闭实盘并平掉实盘持仓')],
  },
  {
    id: 'chain-arb-alerts', before: 'v0.101.2', verdict: 'manual', title: '链上折价套利后台提醒',
    detail: '旧版本按旧估算推送机会提醒；回退前须关闭后台提醒或扫描',
    steps: ['在扫描设置中关闭后台提醒（及后台扫描）'],
    unknownHint: '在「链上折价套利」扫描设置查看后台提醒',
    when: configBlockState(['monitor', 'perpetual'], '后台提醒与扫描设置'),
    sources: [src('docs/chain-arb.md', '回退到 v0.101.1 前先关闭后台提醒'), src('docs/chain-arb.md', '回退前关闭后台提醒'), src('docs/frontend.md', '回退到 v0.101.1 前须关闭后台提醒')],
  },
  {
    id: 'chain-arb-okx', before: 'v0.100.0', verdict: 'manual', title: '链上折价套利的 OKX 扫描',
    detail: 'v0.99.0 不认识 OKX 及其独立费率',
    steps: ['在扫描设置取消 OKX 的独立费率，再取消勾选 OKX 并保存'],
    unknownHint: '在「链上折价套利」扫描设置查看是否选中 OKX',
    when: configBlockState(['monitor', 'perpetual'], 'OKX 扫描设置'),
    sources: [src('docs/chain-arb.md', '回退到 v0.99.0 前在扫描设置取消 OKX 及其独立费率'), src('docs/reviews/2026-11-27-chain-arb-okx.md', '回滚前先在费率设置中取消 OKX 独立费率')],
  },
  {
    id: 'options-m50', before: 'v0.99.0', verdict: 'blocking', title: 'M50 期权策略 trend_m50',
    detail: 'v0.98.0 及更早版本不认识 strategyMode=trend_m50，会拒绝启动；未退役的 M50 跟踪腿在旧版本仍可平仓',
    steps: ['先平掉 M50 持仓（或等到期退役）', '把 config.json 的 options.strategyMode 改回 iron_condor 或 short_strangle'],
    unknownHint: '在期权页查看是否还有未退役的 M50 持仓',
    when: facts => {
      if (!facts.config) return { holds: null, evidence: ['读不到 config.json'] };
      const options = facts.config.options;
      if (options === undefined) return { holds: false, evidence: ['config.json 没有 options 配置块'] };
      if (!isRecord(options)) return { holds: null, evidence: ['options 配置结构无法识别'] };
      if (options.strategyMode === 'trend_m50') return { holds: true, evidence: ['config.json 的 options.strategyMode 是 trend_m50'] };
      return { holds: null, evidence: ['config.json 未选择 trend_m50；之前开出的 M50 持仓只在期权库里，预览不读'] };
    },
    sources: [src('docs/options.md', '回滚到 v0.98.0：先平掉 M50 持仓（或等到期退役）')],
  },
  {
    id: 'dex-auto-config', before: 'v0.93.0', verdict: 'manual', title: 'DEX 配对自动配置',
    detail: '旧版本不读 settings.auto；回退后这些配对仍启用，但按保存参数或默认值继续运行，不再使用自动推荐值',
    steps: ['不想按旧参数继续运行的配对，回退前在总览取消勾选', '需要保留的配对，抄下当前自动生效参数，回退后人工核对'],
    unknownHint: '在「DEX 价差」总览和详情页核对哪些配对启用了自动配置',
    when: dexBusinessState('配对自动配置与启用状态'),
    sources: [src('docs/varlighter.md', '从 v0.93.0 回到 v0.92.1'), src('docs/reviews/2026-11-26-dexspread-auto-config.md', '不想这样就在回退前取消勾选')],
  },
  {
    id: 'dex-installer', before: 'v0.90.0', verdict: 'manual', title: 'DEX 价差独立服务',
    detail: '新安装器停用 DEX 价差服务并把 varlighter.sqlite 复制回执行面；旧安装器回退时 DEX 服务继续运行',
    steps: ['用 v0.90.0 或更新的安装器指定旧版，不要直接运行旧版本自带的 install.sh'],
    sources: [readme('v0.90.0'), src('docs/dexspread.md', '11.6 首次升级、重入与回滚')],
  },
  {
    id: 'dex-two-leg-migration', before: 'v0.88.0', verdict: 'manual', title: 'DEX 两腿库迁移与旧表快照',
    detail: '旧版本只读旧表与旧参数键，只能看到升级时快照；升级后的样本、成交、配对和参数改动看不到，回退期间的旧表改动也不会再次迁回',
    steps: ['接受升级后模拟盘记录与参数改动在旧版不可见', '需要旧版继续使用的配对，回退后人工核对并重建；建议清空旧模拟盘重新开始', '不要依赖回退期间的模拟持仓、成交或参数改动再次升级后自动带回'],
    when: facts => {
      const enabled = dexEnabled(facts);
      if (enabled === false) return { holds: false, evidence: [dexOffReason(facts)] };
      if (enabled === null) return { holds: null, evidence: ['读不到 config.json，无法确认 DEX 价差是否启用'] };
      return { holds: true, evidence: ['DEX 价差默认或显式启用，跨过两腿库迁移边界'] };
    },
    sources: [src('docs/dexspread.md', '3.3 回滚'), src('docs/dexspread.md', '10.3 存储与迁移'), src('docs/varlighter.md', '从 v0.88.0 回到 v0.87.0')],
  },
  {
    id: 'mev-page', before: 'v0.86.0', verdict: 'manual', title: 'MEV 页面启用的热钱包',
    detail: 'v0.85.0 不读数据目录里的 mev-wallet.json，回退后「MEV 套利」页消失、引擎不再运行',
    steps: ['在「MEV 套利」页停止实盘', '不想让热钱包私钥留在服务器上，在「设置」页签移除热钱包'],
    when: facts => {
      const has = fileHas(facts, 'mev-wallet.json');
      if (has === null) return { holds: null, evidence: ['读不到执行面数据目录'] };
      return has ? { holds: true, evidence: ['数据目录有 mev-wallet.json'] } : { holds: false, evidence: ['数据目录没有 mev-wallet.json'] };
    },
    sources: [readme('v0.86.0'), src('docs/mev.md', 'mev-wallet.json')],
  },
  {
    id: 'read-token-v2', before: 'v0.85.0', verdict: 'manual', title: '只读令牌文件 v2 格式',
    detail: 'v0.84.0 与之前只认 version 1 的 read-token.json，读到 v2 拒绝全部令牌（不会放宽权限）',
    steps: ['回退后在令牌面板重新生成令牌；想保留原令牌，回退前从备份恢复 v1 文件'],
    when: readTokenFile,
    sources: [src('docs/mcp.md', '**回退**：回退到 v0.84.0。')],
  },
  {
    id: 'mev-config', before: 'v0.84.0', verdict: 'blocking', title: 'MEV 配置',
    detail: '旧版本不认识 config.json 与密钥文件里的 mev，配置检查失败',
    steps: ['在「MEV 套利」页停止实盘', '在当前版本下执行 sudo bash install.sh --unset-mev'],
    when: facts => anyKey(facts, [['mev']], ['mev']),
    sources: [readme('v0.84.0'), src('docs/mev.md', '1.4 失败时会怎样与怎么回滚')],
  },
  {
    id: 'oil-unsent-asset-quote', before: 'v0.82.1', verdict: 'manual', title: '原油规则待交接通知与资产行 quote 字段',
    detail: '旧版本忽略可选字段；下一次写规则状态时会丢掉 unsent，已解除阻塞但未交出的通知不再补发，资产行的 quote 也不参与旧版计算',
    steps: ['回退前让原油规则通知队列全部交接完成', '需要保留通知证据的，先人工记录待交接项；资产报价口径在回退后人工核对'],
    unknownHint: '在原油页检查规则阻塞通知，在资产页检查报价状态；预览不读业务库',
    when: facts => {
      const configured = anyKey(facts, [['oil'], ['asset']]);
      if (configured.holds === false) return configured;
      return { holds: null, evidence: configured.evidence.concat('unsent 与资产状态在业务库里，无法只读证明是否为空') };
    },
    sources: [src('docs/reviews/2026-11-24-open-defects.md', '原油规则状态 JSON 多一个可选的 `unsent`'), src('docs/oil.md', '7.3 实盘模式（O2b）')],
  },
  {
    id: 'var-token-quote-columns', before: 'v0.82.0', verdict: 'compatible', title: 'Var token 询价新增三列',
    detail: '不用清理文件；samples 多出的三列可空，旧版按列名读写，token 文件未被本模块修改',
    steps: [],
    sources: [src('docs/varlighter.md', '从 v0.82.0 回到 v0.81.0')],
  },
  {
    id: 'var-global-extra', before: 'v0.81.0', verdict: 'compatible', title: 'Var/Lighter globalExtra 与两个可空列',
    detail: '不用迁移库；旧版按列名读写并忽略 globalExtra，但旧版下次保存参数会丢掉 globalExtra，再升级时新增参数回默认值',
    steps: [],
    sources: [src('docs/varlighter.md', '从 v0.81.0 回到 v0.80.x')],
  },
  {
    id: 'monitor-ant-binance-symbol', before: 'v0.80.3', verdict: 'manual', title: 'Anthropic 的 Binance 腿改读 ANTUSDT',
    detail: '旧版继续读已下线的 ANTHROPICUSDT，也无法解释新版保存的每股历史；跨越此边界回退需旧版升级前的行情库备份才能按当时口径查看',
    steps: ['只需继续观察时，知悉旧版 Binance 腿报价与历史口径不正确', '需要按旧口径查看历史时，先准备该旧版升级前的行情库备份，不要拿新版库直接回退'],
    when: facts => {
      const configured = configHas(facts, ['monitor', 'anthropic']);
      if (configured === null) return { holds: null, evidence: ['读不到 config.json，无法确认是否配置 Anthropic 监控'] };
      return configured
        ? { holds: true, evidence: ['config.json 配置了 monitor.anthropic'] }
        : { holds: false, evidence: ['config.json 没有 monitor.anthropic'] };
    },
    sources: [src('docs/monitor.md', 'Binance 腿改读 ANTUSDT（v0.80.3）')],
  },
  {
    id: 'var-lighter-module', before: 'v0.80.0', verdict: 'blocking', title: 'Var/Lighter 模块与 varLighter 开关',
    detail: '回退后 Var/Lighter 页面与接口消失、varlighter.sqlite 原样保留；但 v0.79.1 的顶层键检查不认识 varLighter（包括 "varLighter": false），写了这个键时配置检查失败',
    steps: ['从 config.json 删掉 varLighter'],
    when: facts => anyKey(facts, [['varLighter']]),
    sources: [src('docs/varlighter.md', '回到 v0.79.1：页面与接口消失')],
  },
  {
    id: 'sessions-format', before: 'v0.75.0', verdict: 'manual', title: '页面会话格式',
    detail: '旧版认不出新会话文件时换新，只是需要重新登录；读索引留着不影响旧版，不是数据迁移',
    steps: ['回退后重新登录页面'],
    sources: [src('docs/observability.md', '回滚版本 v0.74.0：读索引在迁移之外建立')],
  },
  {
    id: 'goldoil-config', before: 'v0.74.0', verdict: 'blocking', title: '显式 monitor.goldoil',
    detail: '旧版本不认识 monitor.goldoil，配置检查失败；只由 oil 隐含启用的金油比不写这个键',
    steps: ['从 config.json 删掉 monitor.goldoil（只配了金油比时删去整个 monitor）'],
    when: facts => anyKey(facts, [['monitor', 'goldoil']]),
    sources: [readme('v0.74.0'), src('docs/monitor.md', '回退前须先从 `config.json` 删去 `monitor.goldoil`')],
  },
  {
    id: 'goldoil-jobs', before: 'v0.74.0', verdict: 'blocking', title: '未结束的金油任务',
    detail: '旧版本不认识 XAUUSDT 与金油任务，无法推进、核对或释放',
    steps: ['在「金油」页确认没有未结束或待人工处理的金油任务'],
    unknownHint: '在「金油」页查看任务列表',
    when: moduleState('oil', '金油任务'),
    sources: [readme('v0.74.0'), src('docs/goldoil.md', '回退前须在页面确认没有未结束的金油任务')],
  },
  {
    id: 'news-config', before: 'v0.72.0', verdict: 'blocking', title: 'EQN 快讯配置',
    detail: '旧版本不认识 news，配置检查失败',
    steps: ['从 config.json 删掉 news'],
    when: facts => anyKey(facts, [['news']]),
    sources: [readme('v0.72.0'), src('docs/news.md', '6 回滚')],
  },
  {
    id: 'read-token-auth', before: 'v0.69.0', verdict: 'manual', title: '只读接口令牌',
    detail: '旧版本不认 Authorization 头，令牌请求一律 401；read-token.json 留着无影响',
    steps: ['告知令牌使用方（MCP 等）回退期间令牌不可用'],
    when: readTokenFile,
    sources: [src('docs/mcp.md', '回退到 v0.68.1：旧版本不认 `Authorization` 头')],
  },
  {
    id: 'market-installer', before: 'v0.67.0', verdict: 'manual', title: '独立行情服务',
    detail: '回到双进程版本会停用行情单元，由旧执行进程接回采集',
    steps: ['用支持独立行情服务的安装器指定旧版'],
    sources: [readme('v0.67.0'), src('docs/update.md', '公开行情独立更新（R3）')],
  },
  {
    id: 'oil-hedge-chase', before: 'v0.65.0', verdict: 'blocking', title: '对冲腿本地追价任务',
    detail: 'v0.64.1 的对冲腿只能市价，不能接管未结束的对冲腿本地追价任务',
    steps: ['在原油页、海力士页确认没有未结束的对冲腿本地追价任务'],
    unknownHint: '在原油页、海力士页查看任务',
    when: moduleState('oil', '对冲腿本地追价任务'),
    sources: [src('docs/reviews/2026-11-18-o8-hedge-chase.md', '回退前确认没有未结束的对冲腿本地追价任务')],
  },
  {
    id: 'four-leg-quantity', before: 'v0.64.1', verdict: 'blocking', title: '四腿数量核对与海力士调平归属',
    detail: '旧版本缺少异常数量任务的原单撤销，也不阻止在规则持仓账户上手动调平',
    steps: ['结束或核对在途的四腿与调平任务，在交易所核对数量异常任务的原始委托、成交与持仓', '回退后在规则持有期间避免手动调平'],
    unknownHint: '在原油页、海力士页查看在途任务',
    when: moduleState('oil', '在途四腿与调平任务'),
    sources: [src('docs/reviews/2026-11-18-hynix-four-leg.md', '回退前结束或核对本次涉及的在途任务'), src('docs/oil.md', '前，先在交易所核对数量异常任务的原始委托'), src('docs/hynix.md', '前先处理在途任务，回退后避免在仍有规则持仓的账户上调平')],
  },
  {
    id: 'control-installer', before: 'v0.64.0', verdict: 'manual', title: '控制面与执行面拆分',
    detail: '安装器停止控制面、释放页面端口并恢复单进程',
    steps: ['用 v0.64.0 或更新的安装器指定旧版本'],
    sources: [readme('v0.64.0'), src('docs/update.md', 'v0.64.0 控制面和执行面独立更新（R3）')],
  },
  {
    id: 'ondo-session', before: 'v0.63.0', verdict: 'manual', title: 'Ondo 实盘挂单会话',
    detail: '回退可恢复原页面，但运行中的挂单会话须先停止',
    steps: ['按 Ondo 文档在页面停止会话并确认撤单完成'],
    unknownHint: '在 Ondo 页查看会话状态',
    when: moduleState('ondo', '挂单会话'),
    sources: [src('docs/reviews/2026-11-18-ondo-observe-apr-latency.md', '回退版本为 v0.62.1')],
  },
  { id: 'ondo-ws', before: 'v0.61.0', verdict: 'compatible', title: 'Ondo 盘口改回 REST', detail: '不用改配置；平均值与波动重新累积', steps: [], sources: [readme('v0.61.0')] },
  {
    id: 'ondo-config', before: 'v0.60.0', verdict: 'blocking', title: 'Ondo 配置',
    detail: '旧版本不认识 ondo，配置检查失败、整个服务不启动',
    steps: ['在页面停止实盘挂单并确认撤单完成', '从 config.json 与密钥文件删掉 ondo'],
    when: facts => anyKey(facts, [['ondo']], ['ondo']),
    sources: [readme('v0.60.0')],
  },
  { id: 'oil-ws', before: 'v0.59.0', verdict: 'compatible', title: '原油、海力士盘口改回交易所读取', detail: '不用改配置', steps: [], sources: [readme('v0.59.0'), src('docs/oil.md', '12.4 回滚')] },
  {
    id: 'four-leg', before: 'v0.58.0', verdict: 'blocking', title: '四腿任务',
    detail: '旧版本把一组四腿当作两个独立的同所两腿任务，不再联动停止',
    steps: ['把四腿任务都处理到结束（待人工处理的先人工确认）'],
    unknownHint: '在原油页查看四腿任务',
    when: moduleState('oil', '四腿任务'),
    sources: [readme('v0.58.0'), src('docs/oil.md', '11.5 回滚')],
  },
  { id: 'related-trades', before: 'v0.57.0', verdict: 'compatible', title: '关联交易位置', detail: '不用改配置', steps: [], sources: [readme('v0.57.0'), src('docs/monitor.md', '**详情页右侧栏**（v0.57.0）')] },
  {
    id: 'okx', before: 'v0.56.0', verdict: 'blocking', title: 'OKX 账户',
    detail: '旧版本见到 okx（配置或密钥文件）启动失败；没平的 OKX 持仓旧版本不再管理',
    steps: ['在原油页、海力士页把 OKX 腿的任务处理到结束并停用 OKX 规则', '平掉 OKX 上的持仓', '从 config.json 的 oil.accounts 和密钥文件删掉 okx 项'],
    when: facts => {
      const secret = secretHas(facts, 'okx');
      const accounts = facts.config && isRecord(facts.config.oil) ? facts.config.oil.accounts : undefined;
      const inConfig = facts.config === null ? null : Array.isArray(accounts) ? accounts.some(item => isRecord(item) && item.venue === 'okx') : false;
      const evidence = [...(inConfig ? ['config.json 的 oil.accounts 含 okx 账户'] : []), ...(secret ? ['密钥文件含 okx 项'] : [])];
      if (evidence.length) return { holds: true, evidence };
      if (inConfig === null || secret === null) return { holds: null, evidence: ['读不到 config.json 或密钥文件'] };
      return { holds: false, evidence: ['未发现 okx 账户或密钥'] };
    },
    sources: [readme('v0.56.0'), src('docs/oil.md', '10.5 回滚')],
  },
  { id: 'asset-import', before: 'v0.55.0', verdict: 'compatible', title: '资产页导入原表数据', detail: '不用改配置；asset-backups/ 旧版本不读', steps: [], sources: [readme('v0.55.0'), src('docs/asset.md', 'A-6：原表导入（A08）')] },
  { id: 'fill-cache', before: 'v0.54.0', verdict: 'compatible', title: '持仓页与成交缓存', detail: '不用改配置；fill_cache 只是缓存', steps: [], sources: [readme('v0.54.0'), src('docs/asset.md', 'A-5：持仓与成交（A04、A05）')] },
  {
    id: 'hynix-rules', before: 'v0.53.0', verdict: 'blocking', title: '海力士规则与分批原油规则',
    detail: '旧版本读不了海力士规则与分批规则（不判断、不下单）',
    steps: ['停用全部海力士规则与分批的原油规则，并处理掉它们的持仓与未结束任务'],
    unknownHint: '在原油页、海力士页的自动规则区查看',
    when: moduleState('oil', '海力士规则与分批规则'),
    sources: [readme('v0.53.0'), src('docs/hynix.md', '8.3 存储与旧版本')],
  },
  { id: 'update-probe', before: 'v0.52.1', verdict: 'compatible', title: '每分钟发现新版本', detail: '不用改配置；旧版本每 30 分钟检查一次', steps: [], sources: [readme('v0.52.1'), src('docs/update.md', '3. 每分钟发现新版本（v0.52.1，R2）')] },
  {
    id: 'hynix-rebalance', before: 'v0.52.0', verdict: 'blocking', title: '海力士调平任务',
    detail: '有未结束或待人工处理的调平任务时旧版本启动失败，整个服务不运行',
    steps: ['在「海力士」页确认没有未结束或待人工处理的调平任务；做过调平任务的建议升到修复版本而不是回退'],
    unknownHint: '在「海力士」页查看调平任务',
    when: moduleState('oil', '调平任务'),
    sources: [readme('v0.52.0'), src('docs/hynix.md', '7.5 影响面、失败与回滚')],
  },
  { id: 'online-update', before: 'v0.51.0', verdict: 'compatible', title: '页面在线更新', detail: '不用改配置；更新单元留着无害', steps: [], sources: [readme('v0.51.0'), src('docs/update.md', '2. 实际做法（v0.51.0）')] },
  {
    id: 'oil-notional', before: 'v0.50.0', verdict: 'blocking', title: '原油名义金额上限',
    detail: '旧版本要求 oil.notionalLimits',
    steps: ['在 config.json 的 oil 里补上 "notionalLimits": { "perJob": "200", "openPer24h": "1000" }'],
    when: facts => {
      const oil = configHas(facts, ['oil']);
      if (oil === null) return { holds: null, evidence: ['读不到 config.json'] };
      if (!oil) return { holds: false, evidence: [MODULE_ABSENT('oil')] };
      return configHas(facts, ['oil', 'notionalLimits'])
        ? { holds: false, evidence: ['config.json 的 oil 已有 notionalLimits'] }
        : { holds: true, evidence: ['config.json 的 oil 没有 notionalLimits'] };
    },
    sources: [readme('v0.50.0'), src('docs/oil.md', '回滚：`sudo bash install.sh --version v0.49.2`')],
  },
  {
    id: 'hynix-jobs', before: 'v0.49.0', verdict: 'blocking', title: '海力士任务',
    detail: '旧版本不认识海力士合约，无法推进、核对或释放这些任务',
    steps: ['在「海力士」页确认没有未结束或待人工处理的海力士任务'],
    unknownHint: '在「海力士」页查看任务',
    when: moduleState('oil', '海力士任务'),
    sources: [readme('v0.49.0'), src('docs/hynix.md', '回退前在页面确认没有未结束的海力士任务')],
  },
  { id: 'options-start', before: 'v0.48.0', verdict: 'compatible', title: '期权启动检查', detail: '不用改配置；旧版本期权启动检查失败会让整个服务拒绝启动', steps: [], sources: [readme('v0.48.0'), src('docs/options.md', '3 架构')] },
  {
    id: 'watch', before: 'v0.47.0', verdict: 'blocking', title: '巡检心跳',
    detail: '旧版本不认识 config.json 与密钥文件的 watch，配置检查失败',
    steps: ['执行 sudo bash install.sh --watch-off'],
    when: facts => anyKey(facts, [['watch']], ['watch']),
    sources: [readme('v0.47.0'), src('docs/watch.md', '回退前先执行 `sudo bash install.sh --watch-off`')],
  },
  {
    id: 'ready-probe', before: 'v0.46.0', verdict: 'manual', title: '副服务器巡检的 /api/ready',
    detail: '旧版本没有 /api/ready；巡检地址在副服务器上，本机读不到',
    steps: ['副服务器巡检指向 /api/ready 的，先改回 tcp://<地址>:4720'],
    unknownHint: '在副服务器的 main-watch 配置里查看巡检地址',
    when: () => ({ holds: null, evidence: ['巡检地址只在副服务器上'] }),
    sources: [readme('v0.46.0')],
  },
  {
    id: 'monitor-perpetual', before: 'v0.36.0', verdict: 'blocking', title: '合约价差监控',
    detail: '旧版本不认识 monitor.perpetual',
    steps: ['从 config.json 删掉 monitor.perpetual（只配了合约价差时删掉整个 monitor）'],
    when: facts => anyKey(facts, [['monitor', 'perpetual']]),
    sources: [readme('v0.36.0'), src('docs/monitor.md', 'M-4a：采集器与接口')],
  },
  {
    id: 'feishu-monitor', before: 'v0.30.0', verdict: 'blocking', title: '行情告警机器人',
    detail: '旧版本按白名单读密钥',
    steps: ['从密钥文件删掉 feishuMonitor'],
    when: facts => anyKey(facts, [], ['feishuMonitor']),
    sources: [readme('v0.30.0'), src('docs/monitor.md', 'M-3b：从工作台导入告警档位与机器人')],
  },
  { id: 'oil-pnl', before: 'v0.28.0', verdict: 'compatible', title: '原油盈亏库', detail: '不用改配置；oil-pnl.sqlite 旧版本不读', steps: [], sources: [readme('v0.28.0'), src('docs/oil.md', '9 盈亏、资金费与平仓账本（O4）')] },
  {
    id: 'oil-local-chase', before: 'v0.26.0', verdict: 'blocking', title: '原油本地追价与分批任务',
    detail: '旧版本不认识 local-chase 与 batches，接管未结束的这类任务时行为没有保证',
    steps: ['在原油页确认没有未结束的本地追价或分批任务'],
    unknownHint: '在原油页查看任务',
    when: moduleState('oil', '本地追价与分批任务'),
    sources: [src('docs/oil.md', '先在原油页确认没有未结束的本地追价或分批任务')],
  },
  {
    id: 'monitor-hynix', before: 'v0.21.0', verdict: 'blocking', title: '海力士溢价监控',
    detail: '旧版本不认识 hynix 市场',
    steps: ['从 config.json 删掉 monitor.hynix（只配了海力士时删掉整个 monitor）'],
    when: facts => anyKey(facts, [['monitor', 'hynix']]),
    sources: [readme('v0.21.0'), src('docs/monitor.md', 'M-2b：海力士溢价')],
  },
  {
    id: 'monitor-oil', before: 'v0.20.0', verdict: 'blocking', title: '原油价差监控',
    detail: '旧版本不认识 oil 市场',
    steps: ['从 config.json 删掉 monitor.oil（只配了原油时删掉整个 monitor）'],
    when: facts => anyKey(facts, [['monitor', 'oil']]),
    sources: [readme('v0.20.0'), src('docs/monitor.md', 'M-2a：原油价差')],
  },
  { id: 'asset-connections', before: 'v0.19.0', verdict: 'compatible', title: '资产交易所连接', detail: '不用改配置；回退期间资产页不同步', steps: [], sources: [readme('v0.19.0'), src('docs/asset.md', 'A-3/A-4：凭据、交易所同步、行情与汇率')] },
  { id: 'oil-rules-db', before: 'v0.18.0', verdict: 'compatible', title: '原油自动规则库', detail: '不用改配置；oil-rules.sqlite 旧版本不读', steps: [], sources: [readme('v0.18.0'), src('docs/oil.md', '7 价差自动规则（O2）')] },
  {
    id: 'options-rfq', before: 'v0.17.0', verdict: 'manual', title: '期权组合询价',
    detail: '旧版本不读询价记录；询价成交的组合在收益页显示待核对',
    steps: ['在期权页「组合询价」确认没有未结束的询价（已成交但还没转成跟踪的也算未结束）'],
    unknownHint: '在期权页「组合询价」查看',
    when: moduleState('options', '询价记录'),
    sources: [readme('v0.17.0'), src('docs/options.md', '4 切换与回退')],
  },
  { id: 'asset-locks', before: 'v0.16.0', verdict: 'compatible', title: '资产页写入锁', detail: '不用改配置；资产页回到只读', steps: [], sources: [readme('v0.16.0'), src('docs/asset.md', 'A-2：本地写入')] },
  { id: 'import-panel', before: 'v0.15.0', verdict: 'compatible', title: '导入面板的行情监控与资产账本', detail: '不用改配置', steps: [], sources: [readme('v0.15.0'), src('docs/module-import.md', '8 回滚')] },
  { id: 'options-ledger', before: 'v0.14.0', verdict: 'compatible', title: '期权成交台账与收益采样', detail: '不用改配置；回退期间没有收益采样', steps: [], sources: [readme('v0.14.0'), src('docs/options.md', '4 切换与回退')] },
  {
    id: 'options-auto-open', before: 'v0.13.0', verdict: 'blocking', title: '期权定时开仓字段',
    detail: '旧版本按白名单读期权字段，多出字段会拒绝启动',
    steps: ['在期权页关闭定时开仓、确认没有进行中的期权任务', '从 config.json 的 options 删掉 autoOpen、openHourUtc、openMinuteUtc、openWindowSeconds、marketFallback'],
    when: facts => anyKey(facts, ['autoOpen', 'openHourUtc', 'openMinuteUtc', 'openWindowSeconds', 'marketFallback'].map(key => ['options', key])),
    sources: [readme('v0.13.0'), src('docs/reviews/2026-11-13-options-g2a.md', '回退前在期权页关闭定时开仓、确认没有进行中的任务')],
  },
  {
    id: 'monitor-asset', before: 'v0.12.0', verdict: 'blocking', title: '行情监控与资产账本配置',
    detail: '旧版本不认识 monitor 与 asset',
    steps: ['从 config.json 删掉 monitor 与 asset'],
    when: facts => anyKey(facts, [['monitor'], ['asset']]),
    sources: [readme('v0.12.0'), src('docs/monitor.md', '回退前先删掉 `config.json` 里的 `monitor`'), src('docs/asset.md', '回退前先删掉 `config.json` 里的 `asset`')],
  },
  {
    id: 'options-config', before: 'v0.11.0', verdict: 'blocking', title: '期权配置',
    detail: '旧版本不认识 options 与 bybitOptions',
    steps: ['在期权页确认没有进行中的期权任务和未结束订单', '从 config.json 删掉 options、从密钥文件删掉 bybitOptions'],
    when: facts => anyKey(facts, [['options']], ['bybitOptions']),
    sources: [readme('v0.11.0'), src('docs/options.md', '4 切换与回退')],
  },
  {
    id: 'summary', before: 'v0.10.0', verdict: 'blocking', title: '定时运行摘要',
    detail: '旧版本不认识 summary 与 feishuScheduled；页面导入配对时会自动写入 feishuScheduled',
    steps: ['从 config.json 删掉 summary、从密钥文件删掉 feishuScheduled'],
    when: facts => anyKey(facts, [['summary']], ['feishuScheduled']),
    sources: [readme('v0.10.0'), src('docs/frontend.md', '日志页与定时摘要状态（v0.10.0）')],
  },
  {
    id: 'oil-config', before: 'v0.8.0', verdict: 'blocking', title: '原油配置',
    detail: '旧版本不认识 oil、binance、bybit',
    steps: ['在原油页确认没有未结束的原油任务', '从 config.json 删掉 oil、从密钥文件删掉 binance / bybit'],
    when: facts => anyKey(facts, [['oil']], ['binance', 'bybit']),
    sources: [readme('v0.8.0'), src('docs/oil.md', '4 切换与回退')],
  },
  {
    id: 'transfer-settings', before: 'v0.7.0', verdict: 'manual', title: '页面改过的划转参数',
    detail: '旧版本每次启动都用 config.json 的 transfer 覆盖页面改过的参数',
    steps: ['把页面「设置」里改过的划转参数抄回 config.json 的 transfer（v0.244.0 起页面已没有划转设置，先回到 v0.243.1 在「设置」页抄出）'],
    unknownHint: '配对已在 v0.244.0 下线、页面不再显示划转参数；先回到 v0.243.1 在「设置」页对照 config.json 的 transfer',
    when: facts => {
      if (!facts.config) return { holds: null, evidence: ['读不到 config.json'] };
      const pairs = facts.config.pairs;
      if (!Array.isArray(pairs) || pairs.length === 0) return { holds: false, evidence: ['config.json 没有配对'] };
      return { holds: null, evidence: [`config.json 保留着 ${pairs.length} 个已下线配对；页面改过的参数在执行库里，预览不读`] };
    },
    sources: [readme('v0.7.0'), src('docs/frontend.md', '回退前把页面上的值抄回 `config.json`')],
  },
  {
    id: 'host', before: 'v0.4.0', verdict: 'blocking', title: '监听地址 host',
    detail: '旧版本不认识 host',
    steps: ['从 config.json 删掉 host'],
    when: facts => anyKey(facts, [['host']]),
    sources: [readme('v0.4.0')],
  },
];

function compareTags(a: string, b: string): number {
  const pa = a.slice(1).split('.').map(Number), pb = b.slice(1).split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}
