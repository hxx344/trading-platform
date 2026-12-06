import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// A failed release leaves its tag in Git. Only a published stable release establishes the previous installation pin.
export async function releaseNodePins(head, { cwd = process.cwd(), fetcher = fetch,
  api = process.env.GITHUB_API_URL || 'https://api.github.com', repo = process.env.GITHUB_REPOSITORY,
  token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN } = {}) {
  if (!/^[a-f0-9]{40}$/.test(head)) throw new Error('无法确认发布提交');
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !token) throw new Error('无法核实 GitHub 发布来源');
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (git('rev-parse', '--is-shallow-repository') !== 'false') throw new Error('无法从浅检出确认上一正式版本');
  const pin = ref => {
    const entries = git('show', ref + ':deploy/install.sh').split(/\r?\n/).filter(line => line.startsWith('NODE_VERSION='));
    const version = entries.length === 1 && /^NODE_VERSION=(\d+\.\d+\.\d+)$/.exec(entries[0])?.[1];
    if (!version) throw new Error('无法确认 ' + ref + ' 的 Node 固定版');
    return version;
  };
  const current = pin(head);
  const refs = git('log', '--first-parent', '--no-color', '--decorate=full', '--decorate-refs=refs/tags/v*', '--format=%D', head + '^1');
  for (const ref of refs.split(/, |\r?\n/)) {
    const tag = /^tag: refs\/tags\/(v\d+\.\d+\.\d+)$/.exec(ref)?.[1];
    if (!tag) continue;
    const response = await fetcher(`${api}/repos/${repo}/releases/tags/${tag}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      redirect: 'error', signal: AbortSignal.timeout(20_000),
    });
    if (response.status === 404) continue;
    if (!response.ok) throw new Error(`无法核实正式发布 ${tag}（HTTP ${response.status}）`);
    const release = await response.json();
    if (release?.tag_name !== tag || !Number.isSafeInteger(release.id) || release.id < 1 ||
        typeof release.draft !== 'boolean' || typeof release.prerelease !== 'boolean') throw new Error(`发布记录与 ${tag} 不符`);
    if (release.draft || release.prerelease) continue;
    if (typeof release.published_at !== 'string' || !Number.isFinite(Date.parse(release.published_at))) throw new Error(`无法确认 ${tag} 的发布时间`);
    return [...new Set([pin(tag), current])];
  }
  throw new Error('提交的历史中没有可核实的已公开正式版本');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log((await releaseNodePins(process.argv[2])).join('\n'));
