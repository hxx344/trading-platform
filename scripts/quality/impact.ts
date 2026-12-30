import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { approvedEntries } from '../../test/module-boundaries.ts';
import { testArgs, UNIT_PATTERNS } from '../test.ts';

export function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 << 20, timeout: 30_000 }).trimEnd();
}

const paths = (...args: string[]) => git(...args).split('\0').filter(Boolean);
const modules = ('ai analytics apyx asset aster cap-yt chain-arb control crossex daily-report dex eth exdiv-arb funding-arb funding-ranking fundingbook goldoil hynix market mev monitor native-spread news oil onchain-discount operations options overview replay research security settings token-regime var-screener varlighter').split(' ');
const unit = (file: string) => UNIT_PATTERNS.some(pattern => posix.matchesGlob(file, pattern));
const browser = (file: string) => posix.matchesGlob(file, 'web/browser/*.test.mjs');
const production = /^(?:web\/)?src\//;
const shared = /^(?:src\/(?:core|dual-leg|legs|live|vendor|service)\/|web\/src\/(?:shared|dual-leg)\/)/;
const risky = /(?:^|[./_-])(?:accounts?|adl|auth|balance|cancel|close|confirm|credential[s]?|exec\w*|handoff|hedge|intent|keys?|leverage|login|maker|margin|migrat\w*|orders?|password|place|rebalance|recover\w*|rpi|secret|session|sign\w*|store|trade|transfer|vault|withdraw|writer)(?:[./_-]|$)/i;
// Keep the process boundary in sync with ci.yml. Development-only docs never activate services.
const platform = [
  /^src\/(?:control|market|funding-ranking|dex|core\/lighter-signer)\//,
  /^src\/(?:http[^/]*|runtime|component-build|web-assets|data-dir|login-password|live\/setup|monitor\/(?:perpetual-feed|market-readers))\.ts$/,
  /^src\/vendor\/perpetual-(?:exchanges|stream|.*-reader)\.mjs$/,
  /^src\/service\/(?:remote-.*|main|.*config.*|update.*|crowdsec.*|.*handoff.*|import-.*|workbench-source)\.ts$/,
  /^(?:deploy\/|install\.sh$|scripts\/(?:ci-systemd|build-lighter-signer)|\.github\/(?:actions\/setup\/|workflows\/ci\.yml))/,
];
const crossEntries = new Set(approvedEntries.map(edge => 'src/' + edge.split(' -> ')[1]));
const sensitive = (file: string) => !file.endsWith('.css') && (file.startsWith('src/security/')
  || risky.test(file.replace(/([a-z0-9])([A-Z])/g, '$1-$2')));

function owner(file: string) {
  const name = file.replace(production, '').split('/')[0].toLowerCase();
  return modules.find(key => name === key || name.startsWith(key + '-') || name.startsWith(key + '.'));
}

export function classify(files: string[], risk = '') {
  const reasons = new Set<string>();
  const areas = new Set<string>();
  if (risk === 'R3') reasons.add('R3');
  for (const file of files) {
    if (/\.md$/i.test(file)) continue;
    if (platform.some(pattern => pattern.test(file))) reasons.add('完整安装与 systemd');
    if (crossEntries.has(file)) reasons.add('跨模块共享入口');
    if (production.test(file)) {
      const area = owner(file);
      if (shared.test(file) || !area) reasons.add('共享能力或未登记模块');
      if (area) areas.add(area);
      if (sensitive(file)) reasons.add('交易或权限敏感路径');
    } else if (!/^(?:web\/)?(?:test|browser)\//.test(file)) {
      reasons.add('工程配置、Linux 或未分类路径');
    }
  }
  if (areas.size > 1) reasons.add('跨模块');
  return { areas: [...areas].sort(), fullInstall: reasons.has('完整安装与 systemd'), reasons };
}

// Reverse edges include test fixtures, type imports, lazy chunks, re-exports and Worker URLs.
// Deleted paths stay in the candidate set so old importers cannot disappear silently.
export function reverseGraph(files: string[], read: (file: string) => string) {
  const known = new Set(files);
  const reverse = new Map<string, Set<string>>();
  for (const file of known) {
    if (!/\.[cm]?[jt]sx?$/.test(file) || !/^(?:src|web|scripts|test)\//.test(file)) continue;
    const text = read(file);
    const specs = ts.preProcessFile(text, true, true).importedFiles.map(item => item.fileName);
    for (const match of text.matchAll(/new\s+URL\(\s*['"\x60](\.{1,2}\/[^'"\x60]+)['"\x60]\s*,\s*import\.meta\.url/g)) specs.push(match[1]);
    for (const spec of specs) {
      if (!spec.startsWith('.')) continue;
      const raw = posix.join(posix.dirname(file), spec.split('?')[0]);
      const target = [raw, raw + '.ts', raw + '.tsx', raw + '/index.ts', raw + '/index.tsx', raw.replace(/\.js$/, '.ts')].find(x => known.has(x));
      if (!target) continue;
      if (!reverse.has(target)) reverse.set(target, new Set());
      reverse.get(target)!.add(file);
    }
  }
  return reverse;
}

const associations: [RegExp, RegExp, string][] = [
  [/^src\/|^test\/(?:architecture|module-boundaries)/, /^test\/architecture\.test/, '服务边界'],
  [/^(?:\.github\/|deploy\/|scripts\/|package\.json|test\/(?:architecture|module-boundaries))/, /^test\/(?:ci-workflow-guard|quality[.-])/, '工程契约'],
  [/^src\/(?:crossex\/|read-projections|read-token|mcp)/, /^test\/(?:mcp-readonly|read-token|read-view)\.test/, '只读投影'],
  [/^src\/(?:crossex\/|apyx\/|legs\/|executor|native-spread\/|dual-leg\/|.*(?:arbiter|reservation|rebalance|ownership))/, /^test\/(?:trading-faults|l205-|hynix-rebalance|global-risk|crossex-exec-r3-audit|apyx-exec)/, '同账户、持仓归属及残腿'],
  [/^src\/(?:http|runtime|execution-|leg|executor|store|live\/|sim-venue|connector)/, /^test\/(?:executor(?:-modules)?|trading-faults|native-single)\.test/, '执行与接管'],
  [/^src\/(?:crossex\/|read-projections)/, /^(?:web\/browser|test)\/crossex-(?:maker|rpi|adl|portfolio|auto-resume|recovery|history|execution|balance|orders)/, 'Maker、RPI、ADL 与恢复'],
];

export function select(changed: string[], files: string[], reverse: Map<string, Set<string>>, risk = '') {
  const { areas, reasons, fullInstall } = classify(changed, risk);
  const tests = files.filter(file => unit(file) || browser(file));
  const selected = new Map<string, Set<string>>();
  const priorities = new Map<string, number>();
  const mark = (file: string, why: string, rank: number) => {
    priorities.set(file, Math.min(priorities.get(file) ?? Infinity, rank));
    if (!selected.has(file)) selected.set(file, new Set());
    selected.get(file)!.add(why);
  };
  for (const path of changed) {
    if (/\.md$/i.test(path)) continue;
    let covered = false;
    const seen = new Set([path]);
    const distance = new Map([[path, 0]]);
    const parts = posix.basename(path).split('.')[0].replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase().split('-');
    const relevance = (file: string) => posix.basename(file).split('.')[0].split('-').filter(p => parts.includes(p) && p.length > 2).length;
    for (const file of seen) {
      const depth = distance.get(file)!;
      if ((unit(file) || browser(file)) && files.includes(file)) {
        mark(file, file === path ? '直接修改' : '引用 ' + path, depth === 0 ? -100 : depth === 1 ? 0 : 10 + depth);
        covered = true;
      }
      for (const dependent of reverse.get(file) ?? []) {
        if (!seen.has(dependent)) distance.set(dependent, depth + 1);
        seen.add(dependent);
      }
    }
    const area = production.test(path) && owner(path);
    if (area) {
      const prefix = area === 'native-spread' ? 'native' : area === 'exdiv-arb' ? 'exdiv' : area;
      for (const file of tests) {
        const stem = posix.basename(file).split('.')[0];
        if ((path.startsWith('src/') || file.startsWith('web/')) && (stem === prefix || stem.startsWith(prefix + '-'))) {
          mark(file, '模块 ' + area, relevance(file) ? 2 - relevance(file) : 9);
          covered = true;
        }
      }
    }
    for (const [match, targets, why] of associations) {
      if (!match.test(path)) continue;
      for (const file of tests) if (targets.test(file)) {
        const essential = /^test\/(?:trading-faults|l205-arbiter|crossex-portfolio-adl|crossex-execution|mcp-readonly|read-token)\.test\.ts$/.test(file);
        mark(file, why, essential ? -60 : 3 - relevance(file));
      }
    }
    if (!covered) reasons.add('包含无直接或模块测试覆盖的路径');
    if (!files.includes(path)) reasons.add('包含删除或重命名');
  }
  const list = [...selected.keys()].sort();
  const units = list.filter(unit);
  // Keep the complete graph visible. Direct changes cannot be displaced by broad integrations.
  const shortlist = (paths: string[], limit: number) => paths.toSorted((a, b) => priorities.get(a)! - priorities.get(b)!)
    .filter((file, index) => index < limit || priorities.get(file)! < -50);
  const localUnits = shortlist(units, 16);
  const localBrowsers = shortlist(list.filter(browser), 4);
  if (localUnits.length > 60) reasons.add('直接修改测试过多');
  return { changed, areas, preflight: reasons.size > 0, reasons: [...reasons], fullInstall, units,
    localUnits, localBrowsers, browsers: list.filter(browser), evidence: Object.fromEntries(list.map(file => [file, [...selected.get(file)!]])) };
}

export function plan(base: string, risk = '', end?: string) {
  const start = git('merge-base', '--', base, end ?? 'HEAD');
  const untracked = end ? [] : paths('ls-files', '--others', '--exclude-standard', '-z');
  const diff = ['diff', '--name-only', '--no-renames', '-z'];
  const changed = [...new Set([...paths(...diff, start, ...(end ? [end] : []), '--'),
    ...(!end ? paths(...diff, '--cached', start, '--') : []), ...untracked])].sort();
  const history = git('log', '--format=%B', start + '..' + (end ?? 'HEAD'));
  const level = /^风险等级[：:]\s*R3/m.test(history) ? 'R3' : risk;
  const files = end ? paths('ls-tree', '-r', '--name-only', '-z', end)
    : [...new Set([...paths('ls-files', '-z'), ...untracked])].filter(file => existsSync(file));
  const graph = changed.some(file => !/\.md$/i.test(file))
    ? reverseGraph([...new Set([...files, ...changed])], file => existsSync(file) ? readFileSync(file, 'utf8') : '')
    : new Map<string, Set<string>>();
  return select(changed, files, graph, level);
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    base: { type: 'string', default: 'origin/main' }, risk: { type: 'string' }, json: { type: 'boolean' },
    run: { type: 'boolean' }, browser: { type: 'boolean' },
  } });
  if (values.risk && !/^R[123]$/.test(values.risk)) throw Error('风险等级须为 R1/R2/R3');
  const result = plan(values.base!, values.risk);
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(result.preflight ? '需候选预验 ' + result.reasons.join('、') : '单模块或文档快线');
    console.log('单测 ' + result.units.length + '，浏览器 ' + result.browsers.length);
    for (const file of [...result.localUnits, ...result.localBrowsers]) console.log(file, result.evidence[file].join('、'));
    const deferred = result.units.length + result.browsers.length - result.localUnits.length - result.localBrowsers.length;
    if (deferred) console.log('其余 ' + deferred + ' 个关联文件由 CI 覆盖，完整清单见 --json');
    if (result.localBrowsers.length && !values.browser) console.log('加 --browser 构建并执行定向浏览器验收');
  }
  const run = (args: string[]) => execFileSync(process.execPath, args, { stdio: 'inherit' });
  if (values.run) {
    if (result.localUnits.length > 60) throw Error('超出定向上限，请按计划走完整候选 CI');
    const isolated = 'test/executor-modules.test.ts';
    const others = result.localUnits.filter(file => file !== isolated);
    if (others.length) run(testArgs(others, [], undefined, 3));
    if (result.localUnits.includes(isolated)) run(testArgs([isolated]));
  }
  if (values.browser && result.localBrowsers.length) {
    run(['node_modules/vite/bin/vite.js', 'build', '--config', 'web/vite.config.ts']);
    run(['--test', '--test-concurrency=2', '--test-timeout=90000', ...result.localBrowsers]);
  }
}
