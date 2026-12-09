import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReadTokens } from '../../src/read-token.ts';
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

/**
 * The default page (运行状态, #/status, since the ASTER pairs were retired, docs/pair-removal.md) reads /api/status and the
 * dependency timeline. A fixed answer for each, with rows (`nonempty`) or without, so the first screen always has
 * content to time: the fixture server has no service status of its own.
 */
export function homeViews(dataset, now = Date.UTC(2026, 10, 13, 8, 15)) {
  const rows = dataset === 'nonempty';
  const loops = rows ? [{ name: '两腿任务', lastOkAt: now - 2_000, failures: 0, lastError: null, lastErrorAt: null }] : [];
  const status = {
    health: { startedAt: now - 3_600_000, now, generation: 1, retired: false, schemaVersion: 4, walBytes: 0, walLimitBytes: 64 * 2 ** 20,
      writes: { transactions: rows ? 12 : 0, busy: 0, waitBucketsMs: [1, 10, 100], waitBuckets: [rows ? 12 : 0, 0, 0, 0], maxWaitMs: 0.4, maxHoldMs: 1.2 }, loops },
    budget: { usedLastMinute: rows ? 40 : 0, limitPerMinute: 1200, ipUsedThisMinute: rows ? 40 : null, ipCeiling: 2100, coolingUntil: null, reason: null },
    feishu: { configured: rows, pending: 0, retrying: 0, lastSentAt: rows ? now - 60_000 : null, lastError: null, nextRetryAt: null, retentionMs: 7 * 86_400_000,
      recent: rows ? [{ id: 1, createdAt: now - 60_000, text: '固定告警样本', attempts: 0, nextAt: now - 60_000, sentAt: now - 59_000, lastError: null }] : [] },
  };
  const dependencies = {
    available: true, error: null, now, from: now - 86_400_000, to: now, retentionMs: 7 * 86_400_000, items: [], next: null, keys: [], gaps: [],
    run: { startedAt: now - 3_600_000, lastSeenAt: now }, writes: { failing: false, since: null, lastError: null, unwritten: 0, dropped: 0 },
  };
  return { status: () => status, dependencyHistory: () => dependencies };
}

/** Marks `home-content` once the default page shows the service's status (not its loading or error panel). */
export function instrument(page) {
  return page.addInitScript(() => {
    window.reactCommits = 0;
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = { supportsFiber: true, renderers: new Map(),
      inject(renderer) { const id = this.renderers.size + 1; this.renderers.set(id, renderer); return id; },
      onCommitFiberRoot() { window.reactCommits++; }, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
    };
    new MutationObserver((_, observer) => {
      if (!document.querySelector('[data-status-health]')) return;
      performance.mark('home-content'); observer.disconnect();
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
      news.items.push({ no: 1, time: now, zh: '固定快讯样本', coins: ['BTC'], channels: [], points: [], pushed: false });
    }
    const home = homeViews(dataset, now);
    return { readTokens, views: { status: measure('status', home.status), dependencyHistory: measure('dependencies', home.dependencyHistory) },
      moduleHttp: registerModuleHttp([newsHttp(() => ({ flash: measure('news', () => news), moves: measure('moves', () => moves) }))]),
      shell: () => ({ modules: { news: true }, monitor: {} }),
    };
  });
  return { ...site, views, news, moves, publicToken: token };
}
