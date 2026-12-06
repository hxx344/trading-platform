import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SIM_TRANSFER_PAIR } from '../../src/simulation.ts';
import { createReadTokens } from '../../src/read-token.ts';
import { asterPageState } from '../../src/service/aster-page.ts';
import { newsHttp } from '../../src/service/news.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { loadWebApp } from '../../src/web-assets.ts';
import { bindAccounts } from '../../test/harness.ts';
import { serve } from './fixture.mjs';

export const network = { latency: 80, downloadThroughput: 625_000, uploadThroughput: 625_000, offline: false };
const root = fileURLToPath(new URL('../../', import.meta.url));
export function buildInfo(browser) {
  const dir = process.env.TP_WEB_TEST_DIST ?? join(root, 'web/dist');
  const app = loadWebApp(dir), digest = createHash('sha256').update(app.index);
  for (const [key] of [...app.assets].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
    digest.update(key).update(readFileSync(join(dir, 'assets', key)));
  }
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  return { sha: git(['rev-parse', 'HEAD']), dirty: !!git(['status', '--porcelain']),
    bundleSha256: digest.digest('hex'), node: process.version, browser: browser.version(), network, viewport: '1280x800' };
}

export function instrument(page) {
  return page.addInitScript(() => {
    window.reactCommits = 0;
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = { supportsFiber: true, renderers: new Map(),
      inject(renderer) { const id = this.renderers.size + 1; this.renderers.set(id, renderer); return id; },
      onCommitFiberRoot() { window.reactCommits++; }, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
    };
    new MutationObserver((_, observer) => {
      if (!document.querySelector('.pair-workspace-heading') || !(document.querySelector('[data-pair-row]') || document.body.textContent.includes('还没有配对'))) return;
      performance.mark('pairs-content'); observer.disconnect();
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
}

export async function loadingSite(t, dataset, { publicToken = false } = {}) {
  let token;
  const views = [], now = Date.UTC(2026, 10, 13, 8, 15);
  const news = { connection: { state: 'open', since: now, lastPushAt: now, closeCode: null, reconnects: 0 },
    rest: { at: now, error: null }, items: [] };
  const moves = { loading: false, channels: [{ key: 'synthetic', name: '合成行情', at: now, error: null }], items: [] };
  const measure = (name, read) => () => {
    const begin = performance.now();
    const result = read();
    views.push({ name, ms: performance.now() - begin });
    return result;
  };
  const site = await serve(t, h => {
    const readTokens = publicToken ? createReadTokens({ dir: h.dir, log() {} }) : undefined;
    if (readTokens) token = readTokens.generate({ name: '本地快讯验收', scopes: ['public'] }).token;
    if (dataset === 'nonempty') {
      bindAccounts(h.ex);
      h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
      news.items.push({ no: 1, time: now, zh: '固定快讯样本', coins: ['BTC'], channels: [], points: [], pushed: false });
    }
    return { readTokens, views: { stateFields: measure('pairs', asterPageState(h.ex)) },
      moduleHttp: registerModuleHttp([newsHttp(() => ({ flash: measure('news', () => news), moves: measure('moves', () => moves) }))]),
      shell: () => ({ modules: { news: true }, monitor: {} }),
    };
  });
  return { ...site, views, news, moves, publicToken: token };
}
