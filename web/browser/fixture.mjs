import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { createExecutorServer } from '../../test/executor-http-fixture.ts';
import { createHarness } from '../../test/harness.ts';
import { loadWebApp } from '../../src/web-assets.ts';

export const viewport = { width: 1280, height: 800 };
export const mobile = { width: 390, height: 844 };

// Each test file runs in its own process against an immutable production build. Share only
// its read-only assets, avoiding a synchronous full-bundle gzip for every new HTTP fixture.
const builds = new Map();
function packagedApp(dir) {
  if (!builds.has(dir)) builds.set(dir, loadWebApp(dir));
  return builds.get(dir);
}

export const launchBrowser = () => process.env.TP_BROWSER_WS_ENDPOINT
  ? chromium.connect(process.env.TP_BROWSER_WS_ENDPOINT)
  : chromium.launch(process.env.CHROME_PATH
    ? { executablePath: process.env.CHROME_PATH }
    : { channel: 'chrome' });

/** The packaged page, real login and HTTP router, bound to loopback on a free port. */
export async function serve(t, options = () => ({}), harnessOptions) {
  const harness = createHarness(harnessOptions);
  const token = randomUUID();
  const server = createExecutorServer({
    executor: harness.ex, accessToken: token, app: packagedApp(process.env.TP_WEB_TEST_DIST), log() {}, ...await options(harness),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    harness.dispose();
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function login(context) {
    const response = await context.request.get(origin + '/login?token=' + token, { maxRedirects: 0 });
    assert.ok([302, 303].includes(response.status()), 'temporary fixture session');
    await response.dispose();
  }
  return { origin, login, server };
}

export async function openPage(t, browser, site, size = viewport, options = {}) {
  const context = await browser.newContext({
    viewport: size, reducedMotion: 'reduce',
    ...(options.extraHTTPHeaders ? { extraHTTPHeaders: options.extraHTTPHeaders } : {}),
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.exposeFunction('reportFixtureCsp', directive => errors.push('CSP ' + directive));
  await page.addInitScript(() => {
    window.addEventListener('securitypolicyviolation', event => { void window.reportFixtureCsp(event.effectiveDirective); });
  });
  page.setDefaultTimeout(6_000);
  t.after(async () => {
    try {
      assert.deepEqual(errors, [], 'unhandled page exception');
    } finally { await context.close(); }
  });
  if (site) await site.login(context);
  return page;
}

export async function freeze(page, iso = '2026-11-13T08:14:59Z') {
  await page.clock.install({ time: new Date(iso) });
}

// With polling paused, let the local lazy chunks finish loading, then advance Suspense's reveal timer
// without reaching the first 3s host poll. Callers still check the actual panel and its data.
export async function openStatusWithPausedClock(page, url) {
  await page.goto(url);
  await page.waitForLoadState('networkidle', { timeout: 7_000 });
  await page.clock.runFor(500);
}

export async function visibleText(locator, pattern) {
  await locator.filter({ hasText: pattern }).first().waitFor();
}

export async function hidden(page, value) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, value);
}

/** Holds the next matching real browser request until the test chooses its response. */
export async function nextRequest(page, pattern) {
  const { promise, resolve } = Promise.withResolvers();
  await page.route(pattern, route => resolve(route), { times: 1 });
  return { taken: promise };
}

export const json = async (route, body, status = 200) => {
  // Shell fixtures replace module flags, never the server-authenticated session.
  if (status === 200 && new URL(route.request().url()).pathname === '/api/shell') {
    const response = await route.fetch();
    const scope = response.headers()['x-pa-trade-session'];
    if (scope) return route.fulfill({ json: body, status, headers: { 'x-pa-trade-session': scope } });
  }
  return route.fulfill({ json: body, status });
};

// Chromium can finish cancelling an intercepted request before its simulated late response is released.
export async function lateReply(route, body) {
  try { await json(route, body); } catch (error) {
    if (!route.request().failure()?.errorText.includes('ABORTED')) throw error;
  }
}

export async function hash(page, path) {
  await page.evaluate(path => { location.hash = path; }, path);
}
