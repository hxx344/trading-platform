// Builds the service page into web/dist. The service serves it under a CSP without inline scripts or styles, so
// nothing may be inlined: no module-preload polyfill, no data: assets.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const root = fileURLToPath(new URL('.', import.meta.url));
const anySignalBrowser = path.normalize(fileURLToPath(new URL('./src/shared/any-signal-browser.ts', import.meta.url)));
const anySignalServer = path.normalize(fileURLToPath(new URL('../src/any-signal.mjs', import.meta.url)));

// 仅对共享常量间接牵连的 src/any-signal.mjs 映射到纯浏览器实现，保留对其他误引 node:* 的告警门禁。
const browserAnySignalPlugin = {
  name: 'tp-browser-any-signal',
  enforce: 'pre' as const,
  resolveId(source: string, importer?: string) {
    if (!importer || !source.endsWith('any-signal.mjs')) return null;
    const resolved = path.normalize(path.resolve(path.dirname(importer), source));
    return resolved === anySignalServer ? anySignalBrowser : null;
  },
};

export default defineConfig({
  root,
  base: '/',
  plugins: [browserAnySignalPlugin, react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    assetsDir: 'assets',
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    rolldownOptions: { output: { codeSplitting: { groups: [
      { name: 'vendor-react', test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/ },
      { name: 'vendor-icons', test: /[\\/]node_modules[\\/]lucide-react[\\/]/ },
      // Keep the desk's shared UI and read-only pricing dependencies together. Do not
      // pull either execution screen into the other channel or the shell.
      { name: 'desk-ui', includeDependenciesRecursively: false,
        test: /[\\/]web[\\/]src[\\/](?:SpreadDesk|arbitrage[\\/](?:active|selection)|crossex[\\/](?:desk-navigation|VenueMark))\.tsx?$/ },
      { name: 'desk-entry', includeDependenciesRecursively: false,
        test: /[\\/]web[\\/]src[\\/]crossex[\\/](?:use-)?crossex-entry\.ts$/ },
      { name: 'desk-market', includeDependenciesRecursively: false,
        test: /[\\/]web[\\/]src[\\/]crossex[\\/](?:use-crossex-read|CrossExMarket|OpeningMargin|PairLeverage|portfolio-form|crossex-write|CrossExMakerAdvice|maker-advice|entry-costs)\.tsx?$/ },
      // Keep the HTML entry's static dependencies together when another feature adds a lazy import.
      { name: 'index', test: /[\\/]web[\\/]index\.html$/ },
    ] } } },
    sourcemap: false,
    target: 'es2022',
  },
  // pnpm dev:web against a running service (pnpm service, default port 4720): log in there first, the cookie is shared.
  server: { port: 5173, strictPort: true, proxy: { '/api': process.env.TP_DEV_TARGET ?? 'http://127.0.0.1:4720' } },
});
