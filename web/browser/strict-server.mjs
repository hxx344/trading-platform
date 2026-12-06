import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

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
