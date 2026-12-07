import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

const STRICT_HEADER = 'x-tp-strict-id';

/** File-scoped Vite dev server that routes /api per BrowserContext via a stripped internal header. */
export async function openStrictServer() {
  const directory = mkdtempSync(join(tmpdir(), 'tp-vite-fixture-'));
  const targets = new Map();
  const proxyPlugin = {
    name: 'tp-strict-api-proxy',
    configureServer(server) {
      server.middlewares.use('/api', (req, res) => {
        const id = req.headers[STRICT_HEADER];
        const target = typeof id === 'string' ? targets.get(id) : undefined;
        if (!target) {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'unknown strict proxy target' }));
          return;
        }
        const upstream = new URL('/api' + (req.url ?? ''), target);
        const headers = { ...req.headers };
        delete headers[STRICT_HEADER];
        headers.host = upstream.host;
        const proxyReq = http.request(upstream, { method: req.method, headers }, proxyRes => {
          const dropDownstream = () => { if (!res.destroyed && !res.writableEnded) res.destroy(); };
          proxyRes.on('error', dropDownstream);
          proxyRes.on('aborted', dropDownstream);
          proxyRes.on('close', () => { if (!proxyRes.complete) dropDownstream(); });
          res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
          proxyRes.pipe(res);
        });
        proxyReq.on('error', err => {
          if (res.headersSent) { res.destroy(err); return; }
          res.writeHead(502);
          if (!res.writableEnded) res.end(err.message);
        });
        req.on('error', () => proxyReq.destroy());
        req.on('aborted', () => proxyReq.destroy());
        res.on('close', () => { if (!res.writableEnded) proxyReq.destroy(); });
        req.pipe(proxyReq);
      });
    },
  };
  let vite;
  try {
    vite = await createServer({
      configFile: false, root: fileURLToPath(new URL('../', import.meta.url)), plugins: [react(), proxyPlugin],
      cacheDir: join(directory, 'vite'), logLevel: 'error', optimizeDeps: { include: ['react', 'react-dom/client', 'react-dom', 'lucide-react'] },
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    });
    await vite.listen();
  } catch (error) {
    await vite?.close().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  const url = 'http://127.0.0.1:' + vite.httpServer.address().port + '/browser/strict.html';
  return {
    url,
    bind(t, target) {
      const id = randomUUID();
      targets.set(id, target);
      t.after(() => targets.delete(id));
      return { url, extraHTTPHeaders: { [STRICT_HEADER]: id } };
    },
    async close() {
      targets.clear();
      await vite.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

export async function strictServer(t, target) {
  const directory = mkdtempSync(join(tmpdir(), 'tp-vite-fixture-'));
  const vite = await createServer({
    configFile: false, root: fileURLToPath(new URL('../', import.meta.url)), plugins: [react()],
    cacheDir: join(directory, 'vite'), logLevel: 'error', optimizeDeps: { include: ['react', 'react-dom/client', 'react-dom', 'lucide-react'] },
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null, proxy: { '/api': target } },
  });
  await vite.listen();
  t.after(async () => { await vite.close(); rmSync(directory, { recursive: true, force: true }); });
  return 'http://127.0.0.1:' + vite.httpServer.address().port + '/browser/strict.html';
}
