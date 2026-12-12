import { createServer, type Server } from 'node:http';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { listSegments, openSpool, readSegment } from './reference-spool.ts';
import { startStream } from './reference-stream.ts';

export const PORT = 18743;
export const tailAddress = (ip: string) => isIPv4(ip) && ip.startsWith('100.') && (Number(ip.split('.')[1]) & 192) === 64;
const localAddress = () => networkInterfaces().tailscale0?.find(n => n.family === 'IPv4' && tailAddress(n.address))?.address;

// 只接受指定设备直接发来的请求，不信任转发头。没有配置时不开端口。
export function exportServer(dir: string, version: number, host: string, peer: string) {
  if (!tailAddress(host) || !tailAddress(peer) || host === peer) throw Error('专网地址无效');
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 4096 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.socket.localAddress !== host || req.socket.remoteAddress !== peer || req.method !== 'GET'
      || req.headers.host !== host + ':' + PORT || req.headers.origin || req.headers['x-xyz-lab'] !== '1') {
      res.writeHead(403).end(); return;
    }
    try {
      if (req.url === '/v1/index') {
        const names = listSegments(dir);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ version, at: Date.now(), files: names.slice(-4096), truncated: names.length > 4096 }));
      } else if (req.url?.startsWith('/v1/segments/')) {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(readSegment(dir, req.url.slice('/v1/segments/'.length)));
      } else res.writeHead(404).end();
    } catch { res.writeHead(404).end(); }
  });
  server.maxConnections = 4;
  server.setTimeout(15_000);
  return server;
}

export function startCapture(dir: string, version: number) {
  const reference = process.env.XYZ_REFERENCE;
  const peer = process.env.XYZ_PEER;
  if (!reference || !/^0x[a-fA-F0-9]{40}$/.test(reference) || (peer && !tailAddress(peer))) throw Error('采集参数错误');
  const spool = openSpool(dir, version);
  let server: Server | undefined;
  function serve() {
    const host = localAddress();
    if (server && (!host || server.address() && (server.address() as { address: string }).address !== host)) {
      server.closeAllConnections(); server.close(); server = undefined;
    }
    if (!server && peer && host && host !== peer) {
      const next = exportServer(dir, version, host, peer);
      server = next;
      next.on('error', () => {
        next.closeAllConnections(); next.close();
        if (server === next) server = undefined;
        console.error('研究分片暂不可取回，采集继续');
      });
      next.listen(PORT, host);
    }
  }
  const stop = startStream(reference, row => spool.write(row));
  const timer = peer ? setInterval(serve, 30_000) : undefined;
  if (peer) serve();
  return () => {
    clearInterval(timer);
    server?.closeAllConnections(); server?.close();
    stop();
    spool.close();
  };
}
