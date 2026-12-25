// Shared offline release-manifest parity corpus (#242) consumed by both:
//   - test/update.test.ts (verifies src/service/update-helper.ts on Windows & Linux)
//   - deploy/test-manifest-parity.sh (drives all 4 shell entrypoints + update-helper.ts on Linux CI)
//
// Never uses or touches production signing keys; callers supply an ephemeral offline P-256 test key.
import { createHash, createPrivateKey, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { runUpdateHelper } from '../src/service/update-helper.ts';
import { UPDATE_REQUEST_FILE } from '../src/service/update-handoff.ts';
import { readUpdateResult } from '../src/service/update-legacy.ts';

export type ParityEntrypoint = 'bootstrap' | 'install' | 'watch' | 'mev-worker' | 'update-helper';
export type ParityExpectation = 'accept' | 'reject' | 'n/a';
export type ParityOrigin = 'valid-signed' | 'synthetic-fault' | 'historical-pin';
export type ParityMode =
  | 'default'
  | 'legacy-explicit'
  | 'legacy-latest'
  | 'legacy-other-version'
  | 'legacy-package'
  | 'legacy-page-upgrade';

export const PARITY_ENTRYPOINTS: readonly ParityEntrypoint[] = [
  'bootstrap', 'install', 'watch', 'mev-worker', 'update-helper',
];

export const PARITY_REPO = 'hxx344/trading-platform';
export const PARITY_INSTALLED_VERSION = 'v9999.0.0';
export const PARITY_TARGET_VERSION = 'v9999.0.1';
export const PARITY_OTHER_VERSION = 'v9999.0.2';
export const PARITY_COMMIT = '0123456789abcdef0123456789abcdef01234567';
export const LEGACY_V02961_VERSION = 'v0.296.1';
export const LEGACY_PRE_V02961_VERSION = 'v0.295.0';
export const LEGACY_OTHER_VERSION = 'v0.296.0';
export const LEGACY_V02961_SHA256 = '2b4dd3643d8d0061378f0503bdddd57c565697e1ef68e55d0bd663cd9e24d274';

// Exact published manifest of the sole pre-signature rollback release (v0.296.1).
export const LEGACY_V02961_MANIFEST = [
  'd072f17a958d37fc2f9dc4e4e632a90d9c917839716f52862a7f2e7bb039c596  trading-platform.tar.gz',
  'a19acd033ce3441778df19cc134f949013322a3ab0f5122e34d0cc72657ee3fa  install.sh',
  '70b42f586e1922af35dbfb1fdf2e961df3fcb4ab5136b9b8849d2ded199be5de  install-watch.sh',
  'c08473445e75a66af5608543b4fc6fc99e506417ec54e924c8dc992dc6c38cbc  install-mev-worker.sh',
  '94e68e21e98d0b58dc02ef367126e905a6ca02ef16a4263a9f07da90b7859225  main_watch.py',
  '',
].join('\n');

export const PARITY_ASSET_NAMES = [
  'trading-platform.tar.gz',
  'install.sh',
  'install-watch.sh',
  'install-mev-worker.sh',
  'main_watch.py',
  'bootstrap.sh',
] as const;

export type ParityAssetName = (typeof PARITY_ASSET_NAMES)[number];
export type ParityAssets = Record<ParityAssetName, Buffer>;

export interface ParityCase {
  id: string;
  origin: ParityOrigin;
  rationale: string;
  mode: ParityMode;
  requestedVersion: string;
  /** Error regex (ERE-compatible for both bash grep -Eq and JS RegExp) expected when an entrypoint rejects. */
  rejectReasonPattern: string;
  sums: Buffer;
  /** null means SHA256SUMS.sig is absent (HTTP 404 / missing file). */
  sig: Buffer | null;
  expect: Record<ParityEntrypoint, ParityExpectation>;
}

const sha256Hex = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

/** Produce a valid P-256 DER signature of length <= 71 so appending 1 byte stays within the 72-byte cap. */
function signWithin71Bytes(data: Buffer, privateKey: KeyObject): Buffer {
  for (let attempt = 0; attempt < 64; attempt++) {
    const signature = sign('sha256', data, privateKey);
    if (signature.length <= 71) return signature;
  }
  throw new Error('未能生成不超过 71 字节的 P-256 DER 离线测试签名');
}

function allOf(result: ParityExpectation): Record<ParityEntrypoint, ParityExpectation> {
  return {
    bootstrap: result,
    install: result,
    watch: result,
    'mev-worker': result,
    'update-helper': result,
  };
}

export function defaultParityAssets(): ParityAssets {
  const installerStub = Buffer.from('#!/usr/bin/env bash\n# TP_PAGE_UPGRADE_GUARD=1\nexit 0\n', 'utf8');
  return {
    'trading-platform.tar.gz': Buffer.from('offline-parity-tarball-fixture\n', 'utf8'),
    'install.sh': installerStub,
    'install-watch.sh': Buffer.from('#!/usr/bin/env bash\nexit 0\n', 'utf8'),
    'install-mev-worker.sh': Buffer.from('#!/usr/bin/env bash\nexit 0\n', 'utf8'),
    'main_watch.py': Buffer.from('# offline parity main_watch fixture\n', 'utf8'),
    'bootstrap.sh': Buffer.from('#!/usr/bin/env bash\nexit 0\n', 'utf8'),
  };
}

export function buildManifestParityCorpus(privateKey: KeyObject, assets: ParityAssets): ParityCase[] {
  const legacyDigest = sha256Hex(Buffer.from(LEGACY_V02961_MANIFEST, 'utf8'));
  if (legacyDigest !== LEGACY_V02961_SHA256) {
    throw new Error(`v0.296.1 历史清单固定摘要不匹配：${legacyDigest}`);
  }
  const wrongKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  const digests = Object.fromEntries(
    PARITY_ASSET_NAMES.map(name => [name, sha256Hex(assets[name])]),
  ) as Record<ParityAssetName, string>;

  const headerLine = (repo = PARITY_REPO, version = PARITY_TARGET_VERSION, commit = PARITY_COMMIT): string =>
    `# ${repo} ${version} ${commit}`;
  const rowLine = (name: string, hash: string, sep: '  ' | ' *' = '  '): string => `${hash}${sep}${name}`;
  const buildManifest = (options: {
    header?: string | null;
    rows?: string[];
    trailingNewline?: boolean;
    lineEnding?: '\n' | '\r\n';
  } = {}): Buffer => {
    const header = options.header === undefined ? headerLine() : options.header;
    const rows = options.rows ?? PARITY_ASSET_NAMES.map(name => rowLine(name, digests[name]));
    const sep = options.lineEnding ?? '\n';
    const lines = header === null ? rows : [header, ...rows];
    const text = lines.join(sep) + (options.trailingNewline === false ? '' : sep);
    return Buffer.from(text, 'utf8');
  };

  const signBuf = (data: Buffer, key: KeyObject = privateKey): Buffer => sign('sha256', data, key);
  const standardSums = buildManifest();
  const standardSig = signBuf(standardSums);
  const sig71 = signWithin71Bytes(standardSums, privateKey);
  const legacyBuf = Buffer.from(LEGACY_V02961_MANIFEST, 'utf8');

  const omitAsset = (omitted: ParityAssetName): Buffer =>
    buildManifest({ rows: PARITY_ASSET_NAMES.filter(n => n !== omitted).map(n => rowLine(n, digests[n])) });

  const cases: ParityCase[] = [
    // ---- Valid signed manifests ----
    {
      id: 'valid_standard',
      origin: 'valid-signed',
      rationale: '标准签名发布清单（6 个发布文件、两空格分隔、尾 LF）五入口全部接受',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '',
      sums: standardSums,
      sig: standardSig,
      expect: allOf('accept'),
    },
    {
      id: 'valid_binary_prefix',
      origin: 'valid-signed',
      rationale: '标准 sha256sum 二进制前缀（空格加星号）五入口统一接受，修正旧 bootstrap awk 差异',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '',
      sums: buildManifest({ rows: PARITY_ASSET_NAMES.map(name => rowLine(name, digests[name], ' *')) }),
      sig: null, // filled below
      expect: allOf('accept'),
    },
    {
      id: 'valid_no_trailing_lf',
      origin: 'valid-signed',
      rationale: '末行合法但缺少尾 LF 时五入口一致接受（shell read || [[ -n $line ]] 与 Node 行为对齐）',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '',
      sums: buildManifest({ trailingNewline: false }),
      sig: null,
      expect: allOf('accept'),
    },
    {
      id: 'valid_extra_unknown_file',
      origin: 'valid-signed',
      rationale: '含额外合法文件名条目（如 release.yml 追加附件）时五入口一致接受并忽略非目标项',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '',
      sums: buildManifest({
        rows: [...PARITY_ASSET_NAMES.map(name => rowLine(name, digests[name])), rowLine('extra-notes.txt', '1'.repeat(64))],
      }),
      sig: null,
      expect: allOf('accept'),
    },

    // ---- Signature absence / corruption / key mismatch / trailing bytes ----
    {
      id: 'missing_sig',
      origin: 'synthetic-fault',
      rationale: '缺少 SHA256SUMS.sig 时五入口均在下载载荷前拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: 'SHA256SUMS\\.sig|下载失败|下载发布签名|curl|returned error|22',
      sums: standardSums,
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'empty_sig',
      origin: 'synthetic-fault',
      rationale: '0 字节空签名文件五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '签名|Verification failure',
      sums: standardSums,
      sig: Buffer.alloc(0),
      expect: allOf('reject'),
    },
    {
      id: 'corrupt_sig',
      origin: 'synthetic-fault',
      rationale: '非 DER 损坏签名字节五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '签名|Verification failure',
      sums: standardSums,
      sig: Buffer.from('not-a-valid-der-signature', 'utf8'),
      expect: allOf('reject'),
    },
    {
      id: 'wrong_key_sig',
      origin: 'synthetic-fault',
      rationale: '使用另一把离线 P-256 测试私钥签发的有效 DER 签名五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '签名|Verification failure',
      sums: standardSums,
      sig: signBuf(standardSums, wrongKey),
      expect: allOf('reject'),
    },
    {
      id: 'sig_trailing_byte_within_72',
      origin: 'synthetic-fault',
      rationale: '合法 DER 签名末尾追加 1 字节但总长仍 <= 72 字节时五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '签名|Verification failure',
      sums: standardSums,
      sig: Buffer.concat([sig71, Buffer.from([0x00])]),
      expect: allOf('reject'),
    },
    {
      id: 'sig_oversize_over_72',
      origin: 'synthetic-fault',
      rationale: '签名超过 P-256 DER 72 字节上限时五入口显式长度守卫一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '签名长度异常',
      sums: standardSums,
      sig: Buffer.concat([standardSig, Buffer.from([0x00, 0x01, 0x02, 0x03])]),
      expect: allOf('reject'),
    },
    {
      id: 'tampered_manifest_after_sign',
      origin: 'synthetic-fault',
      rationale: '签名后篡改清单字节（模拟中间人替换文件摘要）五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '签名|Verification failure',
      sums: Buffer.from(standardSums.toString('utf8').replace(PARITY_COMMIT, 'f'.repeat(40)), 'utf8'),
      sig: standardSig,
      expect: allOf('reject'),
    },
    {
      id: 'truncated_after_sign',
      origin: 'synthetic-fault',
      rationale: '签名后截断末字节导致摘要与签名失配五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '签名|Verification failure',
      sums: standardSums.subarray(0, standardSums.length - 1),
      sig: standardSig,
      expect: allOf('reject'),
    },

    // ---- Signed header validation faults ----
    {
      id: 'wrong_repo',
      origin: 'synthetic-fault',
      rationale: '清单头行仓库名不是 hxx344/trading-platform 时五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '仓库|版本|提交|不符|格式不正确',
      sums: buildManifest({ header: headerLine('evil/trading-platform') }),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'invalid_version_format',
      origin: 'synthetic-fault',
      rationale: '清单头行版本带预发布后缀（非 vX.Y.Z）时五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '仓库|版本|提交|不符|格式不正确',
      sums: buildManifest({ header: headerLine(PARITY_REPO, `${PARITY_TARGET_VERSION}-rc1`) }),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'wrong_version_mismatch',
      origin: 'synthetic-fault',
      rationale: '签名清单声明 v9999.0.2 而请求目标为 v9999.0.1：四个定版入口在头行拒收，bootstrap 按清单版本下载目标不存在且零执行',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '不一致|不符|curl|22|下载失败',
      sums: buildManifest({ header: headerLine(PARITY_REPO, PARITY_OTHER_VERSION) }),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'bad_commit_upper',
      origin: 'synthetic-fault',
      rationale: '清单头行提交哈希含大写十六进制时五入口在 LC_ALL=C 下一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '仓库|版本|提交|不符|格式不正确',
      sums: buildManifest({ header: headerLine(PARITY_REPO, PARITY_TARGET_VERSION, 'A'.repeat(40)) }),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'bad_commit_short',
      origin: 'synthetic-fault',
      rationale: '清单头行提交哈希不足 40 位时五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '仓库|版本|提交|不符|格式不正确',
      sums: buildManifest({ header: headerLine(PARITY_REPO, PARITY_TARGET_VERSION, PARITY_COMMIT.slice(0, 39)) }),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'header_leading_space',
      origin: 'synthetic-fault',
      rationale: '清单头行带前导空格时五入口一致拒绝（回归旧 bootstrap 缺少 IFS= 漏洞）',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '仓库|版本|提交|不符|格式不正确',
      sums: buildManifest({ header: ` ${headerLine()}` }),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'missing_header',
      origin: 'synthetic-fault',
      rationale: '非历史回退清单缺少 # repo version commit 头行时五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '仓库|版本|提交|不符|格式不正确',
      sums: buildManifest({ header: null }),
      sig: null,
      expect: allOf('reject'),
    },

    // ---- Missing target entries ----
    {
      id: 'missing_all_targets',
      origin: 'synthetic-fault',
      rationale: '清单仅含无关文件而缺少全部安装/更新目标摘要时五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '缺少|没有',
      sums: buildManifest({ rows: [rowLine('extra-notes.txt', '2'.repeat(64))] }),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'missing_install_sh',
      origin: 'synthetic-fault',
      rationale: '清单缺少 install.sh：bootstrap(install.sh) 与 update-helper 拒绝，其余三入口不依赖 install.sh',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '缺少',
      sums: omitAsset('install.sh'),
      sig: null,
      expect: {
        bootstrap: 'reject',
        install: 'accept',
        watch: 'accept',
        'mev-worker': 'accept',
        'update-helper': 'reject',
      },
    },
    {
      id: 'missing_tarball',
      origin: 'synthetic-fault',
      rationale: '清单缺少 trading-platform.tar.gz：install / mev-worker / update-helper 拒绝，bootstrap / watch 仅校验各自目标',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '缺少|没有',
      sums: omitAsset('trading-platform.tar.gz'),
      sig: null,
      expect: {
        bootstrap: 'accept',
        install: 'reject',
        watch: 'accept',
        'mev-worker': 'reject',
        'update-helper': 'reject',
      },
    },
    {
      id: 'missing_main_watch',
      origin: 'synthetic-fault',
      rationale: '清单缺少 main_watch.py：仅 install-watch.sh 拒绝，其余入口不依赖巡检程序',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '没有副服务器巡检文件',
      sums: omitAsset('main_watch.py'),
      sig: null,
      expect: {
        bootstrap: 'accept',
        install: 'accept',
        watch: 'reject',
        'mev-worker': 'accept',
        'update-helper': 'accept',
      },
    },

    // ---- Duplicate / malformed / illegal unknown entries ----
    {
      id: 'duplicate_target_entry',
      origin: 'synthetic-fault',
      rationale: '目标文件 install.sh 以文本与二进制前缀重复出现时五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '重复',
      sums: buildManifest({
        rows: [...PARITY_ASSET_NAMES.map(name => rowLine(name, digests[name])), rowLine('install.sh', '3'.repeat(64), ' *')],
      }),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'duplicate_other_entry',
      origin: 'synthetic-fault',
      rationale: '非目标文件 bootstrap.sh 重复出现时五入口一致拒绝（回归旧 bootstrap 仅过滤目标行漏洞）',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '重复',
      sums: buildManifest({
        rows: [...PARITY_ASSET_NAMES.map(name => rowLine(name, digests[name])), rowLine('bootstrap.sh', '4'.repeat(64))],
      }),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'malformed_row',
      origin: 'synthetic-fault',
      rationale: '清单末尾含畸形行时五入口全量校验一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '格式无效|格式不正确',
      sums: buildManifest({
        rows: [...PARITY_ASSET_NAMES.map(name => rowLine(name, digests[name])), 'malformed-garbage-line'],
      }),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'malformed_extra_column',
      origin: 'synthetic-fault',
      rationale: '清单行尾附多余列时五入口一致拒绝（回归旧 bootstrap awk 只读 $1/$2 漏洞）',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '格式无效|格式不正确',
      sums: buildManifest({
        rows: PARITY_ASSET_NAMES.map(name =>
          name === 'install.sh' ? `${digests[name]}  ${name}  extra` : rowLine(name, digests[name]),
        ),
      }),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'malformed_uppercase_digest',
      origin: 'synthetic-fault',
      rationale: '摘要含大写十六进制时五入口在 LC_ALL=C 规则下一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '格式无效|格式不正确',
      sums: buildManifest({
        rows: [...PARITY_ASSET_NAMES.map(name => rowLine(name, digests[name])), rowLine('extra-upper.txt', 'A'.repeat(64))],
      }),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'malformed_path_traversal',
      origin: 'synthetic-fault',
      rationale: '含路径穿越或非法未知文件名（../evil.sh）时五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '格式无效|格式不正确',
      sums: buildManifest({
        rows: [...PARITY_ASSET_NAMES.map(name => rowLine(name, digests[name])), rowLine('../evil.sh', '5'.repeat(64))],
      }),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'malformed_trailing_blank',
      origin: 'synthetic-fault',
      rationale: '清单末尾多出空行（\\n\\n）时五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '格式无效|格式不正确',
      sums: Buffer.concat([standardSums, Buffer.from('\n', 'utf8')]),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'malformed_crlf',
      origin: 'synthetic-fault',
      rationale: '清单使用 CRLF（\\r\\n）换行时五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '仓库|版本|提交|不符|格式不正确|格式无效',
      sums: buildManifest({ lineEnding: '\r\n' }),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'malformed_row_crlf',
      origin: 'synthetic-fault',
      rationale: 'LF 头行通过后，单条摘要行尾含 CR（\\r\\n）时五入口行解析器一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '格式无效|格式不正确',
      sums: buildManifest({
        rows: PARITY_ASSET_NAMES.map((name, index) =>
          index === 0 ? `${rowLine(name, digests[name])}\r` : rowLine(name, digests[name]),
        ),
      }),
      sig: null,
      expect: allOf('reject'),
    },

    // ---- NUL byte & truncation faults (validly signed to reach parser boundary!) ----
    {
      id: 'nul_in_header',
      origin: 'synthetic-fault',
      rationale: '头行中段嵌入 NUL（0x00）字节时五入口在解析前一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '非法字符',
      sums: buildManifest({ header: `# ${PARITY_REPO}\0 ${PARITY_TARGET_VERSION} ${PARITY_COMMIT}` }),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'nul_in_manifest',
      origin: 'synthetic-fault',
      rationale: '清单含 NUL（0x00）字节时五入口在解析前一致拒绝（回归旧 bootstrap 与 update-helper 缺 NUL 守卫）',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '非法字符',
      sums: Buffer.concat([standardSums, Buffer.from([0x00])]),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'truncated_header_only',
      origin: 'synthetic-fault',
      rationale: '清单截断于头行（无换行符与条目）时五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '缺少版本',
      sums: Buffer.from(headerLine(), 'utf8'),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'truncated_mid_row',
      origin: 'synthetic-fault',
      rationale: '清单在最后一行摘要中途截断时五入口一致拒绝',
      mode: 'default',
      requestedVersion: PARITY_TARGET_VERSION,
      rejectReasonPattern: '格式无效|格式不正确',
      sums: Buffer.concat([standardSums, Buffer.from('0123456789abcdef', 'utf8')]),
      sig: null,
      expect: allOf('reject'),
    },

    // ---- Historical v0.296.1 pinned digest exception & strict non-widening guards ----
    {
      id: 'legacy_v02961_exact_explicit',
      origin: 'historical-pin',
      rationale: '显式在线指定 --version v0.296.1 且清单精确匹配固定 SHA-256 时仅三个 CLI 安装器放行清单（仍核对载荷摘要），bootstrap 与 update-helper 拒绝',
      mode: 'legacy-explicit',
      requestedVersion: LEGACY_V02961_VERSION,
      rejectReasonPattern: 'SHA256SUMS\\.sig|下载失败|curl|22',
      sums: legacyBuf,
      sig: null,
      expect: {
        bootstrap: 'reject',
        install: 'accept',
        watch: 'accept',
        'mev-worker': 'accept',
        'update-helper': 'reject',
      },
    },
    {
      id: 'legacy_v02961_modified',
      origin: 'historical-pin',
      rationale: 'v0.296.1 历史清单被改动 1 字节时五入口全部拒绝且零下载载荷',
      mode: 'legacy-explicit',
      requestedVersion: LEGACY_V02961_VERSION,
      rejectReasonPattern: '固定摘要不一致|SHA256SUMS\\.sig|下载失败|curl|22',
      sums: Buffer.concat([legacyBuf, Buffer.from('\n', 'utf8')]),
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'legacy_v02961_widened_latest',
      origin: 'historical-pin',
      rationale: '经 --latest-version v0.296.1 自动解析版本不得套用无签名固定摘要例外',
      mode: 'legacy-latest',
      requestedVersion: LEGACY_V02961_VERSION,
      rejectReasonPattern: 'SHA256SUMS\\.sig|下载失败|下载发布签名|curl|22',
      sums: legacyBuf,
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'legacy_v02961_widened_other_ver',
      origin: 'historical-pin',
      rationale: '其他未签名历史版本（v0.296.0）即使复用 v0.296.1 清单字节也不得放行',
      mode: 'legacy-other-version',
      requestedVersion: LEGACY_OTHER_VERSION,
      rejectReasonPattern: 'SHA256SUMS\\.sig|下载失败|下载发布签名|curl|22',
      sums: legacyBuf,
      sig: null,
      expect: allOf('reject'),
    },
    {
      id: 'legacy_v02961_widened_package',
      origin: 'historical-pin',
      rationale: '离线 --package 目录不适用 v0.296.1 无签名例外（install 与 mev-worker 均拒绝）',
      mode: 'legacy-package',
      requestedVersion: LEGACY_V02961_VERSION,
      rejectReasonPattern: '缺少签名|SHA256SUMS\\.sig',
      sums: legacyBuf,
      sig: null,
      expect: {
        bootstrap: 'n/a',
        install: 'reject',
        watch: 'n/a',
        'mev-worker': 'reject',
        'update-helper': 'n/a',
      },
    },
    {
      id: 'legacy_v02961_widened_page_upgrade',
      origin: 'historical-pin',
      rationale: '页面更新链路（--upgrade-from 与 update-helper）不得套用 v0.296.1 无签名例外',
      mode: 'legacy-page-upgrade',
      requestedVersion: LEGACY_V02961_VERSION,
      rejectReasonPattern: 'SHA256SUMS\\.sig|下载失败',
      sums: legacyBuf,
      sig: null,
      expect: {
        bootstrap: 'n/a',
        install: 'reject',
        watch: 'n/a',
        'mev-worker': 'n/a',
        'update-helper': 'reject',
      },
    },
  ];

  // Auto-sign cases that explicitly left sig=null for freshly built manifests (except missing_sig and legacy-*).
  const unsignedIds = new Set([
    'missing_sig',
    'legacy_v02961_exact_explicit',
    'legacy_v02961_modified',
    'legacy_v02961_widened_latest',
    'legacy_v02961_widened_other_ver',
    'legacy_v02961_widened_package',
    'legacy_v02961_widened_page_upgrade',
  ]);
  for (const item of cases) {
    if (item.sig === null && !unsignedIds.has(item.id)) {
      item.sig = signBuf(item.sums);
    }
  }
  return cases;
}

function loadAssetsFromDir(dir: string): ParityAssets {
  return Object.fromEntries(
    PARITY_ASSET_NAMES.map(name => [name, readFileSync(join(dir, name))]),
  ) as ParityAssets;
}

function emitCorpus(outDir: string, keyPath: string, assetsDir: string): void {
  const privateKey = createPrivateKey(readFileSync(keyPath, 'utf8'));
  const assets = loadAssetsFromDir(assetsDir);
  const cases = buildManifestParityCorpus(privateKey, assets);
  mkdirSync(outDir, { recursive: true });
  const tsvLines: string[] = [];
  for (const item of cases) {
    const caseDir = join(outDir, item.id);
    mkdirSync(caseDir, { recursive: true });
    writeFileSync(join(caseDir, 'SHA256SUMS'), item.sums);
    if (item.sig !== null) writeFileSync(join(caseDir, 'SHA256SUMS.sig'), item.sig);
    tsvLines.push([
      item.id,
      item.origin,
      item.mode,
      item.requestedVersion,
      item.expect.bootstrap,
      item.expect.install,
      item.expect.watch,
      item.expect['mev-worker'],
      item.expect['update-helper'],
      item.rejectReasonPattern || '-',
    ].join('\t'));
  }
  writeFileSync(join(outDir, 'cases.tsv'), tsvLines.join('\n') + '\n', 'utf8');
  writeFileSync(join(outDir, 'cases.json'), JSON.stringify(cases.map(({ sums: _s, sig: _g, ...meta }) => meta), null, 2) + '\n', 'utf8');
}

async function verifyUpdateHelperAgainstCorpus(corpusDir: string, publicKeyBase64: string, assetsDir: string): Promise<void> {
  const assets = loadAssetsFromDir(assetsDir);
  const metadata = JSON.parse(readFileSync(join(corpusDir, 'cases.json'), 'utf8')) as Array<Omit<ParityCase, 'sums' | 'sig'>>;
  const results: Record<string, string> = {};
  let failures = 0;
  for (const item of metadata) {
    const expected = item.expect['update-helper'];
    if (expected === 'n/a') {
      results[item.id] = 'n/a';
      continue;
    }
    const root = mkdtempSync(join(tmpdir(), 'tp-parity-helper-'));
    try {
      const app = join(root, 'opt');
      const dir = join(root, 'update');
      const data = join(root, 'var');
      const fromVersion = item.mode.startsWith('legacy-') ? LEGACY_PRE_V02961_VERSION : PARITY_INSTALLED_VERSION;
      for (const path of [join(app, 'releases', 'old'), join(app, 'releases', 'new'), dir, data]) {
        mkdirSync(path, { recursive: true });
      }
      writeFileSync(join(app, 'releases', 'old', 'VERSION'), `${fromVersion} abcdef123456\n`);
      writeFileSync(join(app, 'releases', 'new', 'VERSION'), `${item.requestedVersion} 0123456789ab\n`);
      symlinkSync(join(app, 'releases', 'old'), join(app, 'current'), 'junction');
      const id = randomUUID();
      writeFileSync(join(dir, UPDATE_REQUEST_FILE), JSON.stringify({ id, version: item.requestedVersion, at: Date.now() }), { mode: 0o600 });

      const caseDir = join(corpusDir, item.id);
      const sumsBytes = readFileSync(join(caseDir, 'SHA256SUMS'));
      const sigPath = join(caseDir, 'SHA256SUMS.sig');
      const downloaded: string[] = [];
      let installerCalls = 0;

      await runUpdateHelper({
        dir,
        appDir: app,
        dataDir: data,
        confDir: join(root, 'etc'),
        importDir: join(root, 'import'),
        dexConfDir: join(root, 'etc-dex'),
        releasePublicKey: publicKeyBase64,
        checkHandoffDir: () => undefined,
        log: () => undefined,
        download(url, target) {
          const name = url.split('/').at(-1)!;
          downloaded.push(name);
          if (name === 'SHA256SUMS') { writeFileSync(target, sumsBytes); return; }
          if (name === 'SHA256SUMS.sig') {
            try { writeFileSync(target, readFileSync(sigPath)); return; }
            catch { throw new Error(`下载失败：${url}`); }
          }
          if (name === 'install.sh') { writeFileSync(target, assets['install.sh']); return; }
          throw new Error(`下载失败：${url}`);
        },
        async runInstaller(_script, _args, _onLine, env) {
          installerCalls++;
          if (env.TP_VERIFIED_SUMS_SHA256 !== sha256Hex(sumsBytes)) {
            throw new Error('TP_VERIFIED_SUMS_SHA256 与已验清单字节不一致');
          }
          rmSync(join(app, 'current'));
          symlinkSync(join(app, 'releases', 'new'), join(app, 'current'), 'junction');
          return 0;
        },
      });

      const receipt = readUpdateResult(dir);
      const actual: ParityExpectation = receipt?.phase === 'done' && installerCalls === 1 ? 'accept' : 'reject';
      results[item.id] = actual;
      const reasonRe = item.rejectReasonPattern ? new RegExp(item.rejectReasonPattern) : null;
      if (actual !== expected) {
        process.stderr.write(`FAIL update-helper ${item.id}: expected=${expected} actual=${actual} msg=${receipt?.message ?? ''}\n`);
        failures++;
      } else if (expected === 'reject') {
        if (installerCalls !== 0 || downloaded.includes('install.sh') || receipt?.installed !== fromVersion
            || (reasonRe && !reasonRe.test(receipt?.message ?? ''))) {
          process.stderr.write(
            `FAIL update-helper ${item.id}: reject invariant broken (calls=${installerCalls}, downloaded=${downloaded.join(',')}, installed=${receipt?.installed}, msg=${receipt?.message})\n`,
          );
          failures++;
        }
      } else if (!downloaded.includes('install.sh')) {
        process.stderr.write(`FAIL update-helper ${item.id}: accept did not fetch install.sh\n`);
        failures++;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  process.stdout.write(JSON.stringify(results) + '\n');
  if (failures > 0) process.exitCode = 1;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      emit: { type: 'string' },
      key: { type: 'string' },
      assets: { type: 'string' },
      'verify-helper': { type: 'string' },
      pub: { type: 'string' },
    },
  });
  if (values.emit) {
    if (!values.key || !values.assets) throw new Error('需要 --emit、--key 与 --assets');
    emitCorpus(values.emit, values.key, values.assets);
  } else if (values['verify-helper']) {
    if (!values.pub || !values.assets) throw new Error('需要 --verify-helper、--pub 与 --assets');
    await verifyUpdateHelperAgainstCorpus(values['verify-helper'], values.pub, values.assets);
  } else {
    throw new Error('请指定 --emit 或 --verify-helper');
  }
}
