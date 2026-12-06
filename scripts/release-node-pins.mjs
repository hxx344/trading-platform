import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// A tag recheck can have neither event.before nor a main run. Compare the released installation pins on first-parent history.
export function releaseNodePins(head, cwd = process.cwd()) {
  if (!/^[a-f0-9]{40}$/.test(head)) throw new Error('无法确认发布提交');
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (git('rev-parse', '--is-shallow-repository') !== 'false') throw new Error('无法从浅检出确认上一正式版本');
  const previous = git('describe', '--tags', '--first-parent', '--abbrev=0', '--match', 'v[0-9]*.[0-9]*.[0-9]*',
    '--exclude', '*-*', '--exclude', '*+*', head + '^1');
  if (!/^v\d+\.\d+\.\d+$/.test(previous)) throw new Error('无法确认上一正式版本');
  const pin = ref => {
    const entries = git('show', ref + ':deploy/install.sh').split(/\r?\n/).filter(line => line.startsWith('NODE_VERSION='));
    const version = entries.length === 1 && /^NODE_VERSION=(\d+\.\d+\.\d+)$/.exec(entries[0])?.[1];
    if (!version) throw new Error('无法确认 ' + ref + ' 的 Node 固定版');
    return version;
  };
  return [...new Set([pin(previous), pin(head)])];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(releaseNodePins(process.argv[2]).join('\n'));
