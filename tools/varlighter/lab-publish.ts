// 本地从已验证的 Git 对象发布。通道只有一份签名清单和一个可独立校验的首次安装脚本。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sign } from 'node:crypto';
import { BRANCH, files, launch, manifest, sha, type Manifest } from './lab-update.ts';

export function installer(template: string, source: string) {
  const marker = '// LAB_UPDATE_SOURCE';
  if (template.split(marker).length !== 2 || /^XYZ_LAB_ENTRY$/m.test(source)) throw Error('安装模板不匹配');
  return template.replace(marker, () => source.trimEnd());
}

function git(args: string[], input?: string) {
  return execFileSync('git', args, { input, windowsHide: true, timeout: 90_000, encoding: 'utf8' });
}

function publish(version: number) {
  if (!Number.isSafeInteger(version) || version <= 0) throw Error('需要递增的正整数版本');
  if (git(['status', '--porcelain']).trim()) throw Error('请先提交并检查工作区');
  const repo = 'hxx344/trading-platform';
  if (git(['remote', 'get-url', '--push', 'origin']).trim() !== 'https://github.com/' + repo + '.git') throw Error('推送目标不符');
  git(['fetch', 'origin', 'main']);
  const commit = git(['rev-parse', 'HEAD']).trim();
  git(['merge-base', '--is-ancestor', commit, 'origin/main']);
  const runs: { status: string; conclusion: string; headSha: string }[] = JSON.parse(execFileSync('gh', [
    'run', 'list', '--repo', repo, '--workflow', 'ci.yml', '--branch', 'main', '--commit', commit, '--limit', '1',
    '--json', 'headSha,status,conclusion',
  ], { encoding: 'utf8', timeout: 30_000, windowsHide: true }));
  if (runs[0]?.headSha !== commit || runs[0].status !== 'completed' || runs[0].conclusion !== 'success') throw Error('该提交的主线 CI 未通过');
  const ref = 'refs/heads/' + BRANCH;
  const parent = git(['ls-remote', '--heads', 'origin', ref]).trim().split(/\s/)[0];
  if (parent) {
    git(['fetch', 'origin', ref]);
    const previous = manifest(JSON.parse(git(['show', parent + ':channel.json'])));
    if (previous.version >= version) throw Error('版本未前进');
    git(['merge-base', '--is-ancestor', previous.commit, commit]);
  }
  const source = (file: string) => git(['show', commit + ':' + file]);
  const sources = Object.fromEntries(files.map(name => [name, source('tools/varlighter/' + name)]));
  if (typeof launch(sources, true) === 'string') throw Error('空目录自检失败');
  const release: Manifest = { channel: BRANCH, commit, version,
    hashes: Object.fromEntries(files.map(name => [name, sha(sources[name])])) };
  const body = JSON.stringify(release);
  const key = readFileSync(join(homedir(), '.config/xyz-io-lab/signing.pem'));
  const signed = { body, signature: sign(null, Buffer.from(body), key).toString('base64') };
  manifest(signed);
  const script = installer(source('deploy/install-xyz-lab.sh'), source('tools/varlighter/lab-update.ts'));
  const blob = (value: string) => git(['hash-object', '-w', '--stdin'], value).trim();
  const tree = git(['mktree'], '100644 blob ' + blob(JSON.stringify(signed) + '\n') + '\tchannel.json\n100755 blob '
    + blob(script) + '\tinstall.sh\n').trim();
  const message = 'chore(xyz-io): 发布独立原型 r' + version + '\n\n更新说明：同步已通过验证的原型版本。\n风险等级：R3（独立升级通道）\n'
    + '已运行：主线 CI、空目录离线自检及清单验签。\n源提交：' + commit + '\n\nCo-authored-by: Codex <noreply@openai.com>\n';
  const channel = git(['commit-tree', tree, ...(parent ? ['-p', parent] : [])], message).trim();
  if (git(['log', '-1', '--format=%B', channel]).trim() !== message.trim()) throw Error('提交签名行核对失败');
  git(['push', 'origin', channel + ':' + ref]);
  if (!git(['ls-remote', '--heads', 'origin', ref]).startsWith(channel + '\t')) throw Error('远端通道未核实');
  console.log(JSON.stringify({ version, commit, channel, installerSha256: sha(script) }));
}

if (import.meta.main) publish(Number(process.argv[2]));
